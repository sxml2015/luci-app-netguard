#!/bin/sh
set -eu

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PKG_DIR="$ROOT_DIR/luci-app-netguard"
CTL="$PKG_DIR/root/usr/sbin/netguard-ctl"
RPCD="$PKG_DIR/root/usr/libexec/rpcd/luci.netguard"
JS_VIEW="$PKG_DIR/htdocs/luci-static/resources/view/netguard/overview.js"
ACL_JSON="$PKG_DIR/root/usr/share/rpcd/acl.d/luci-app-netguard.json"
MENU_JSON="$PKG_DIR/root/usr/share/luci/menu.d/luci-app-netguard.json"

export TZ=UTC0

pass() {
	printf 'PASS: %s\n' "$1"
}

fail() {
	printf 'FAIL: %s\n' "$1" >&2
	exit 1
}

# 1. Shell syntax checks
for f in \
	"$PKG_DIR/root/etc/init.d/netguard" \
	"$PKG_DIR/root/etc/hotplug.d/firewall/90-netguard" \
	"$PKG_DIR/root/etc/uci-defaults/99-luci-app-netguard" \
	"$RPCD" \
	"$CTL"
do
	sh -n "$f" || fail "sh -n failed for $f"
done
pass "shell syntax (sh -n) on all 5 scripts"

# 2. Zero CRLF check across package files
python - "$PKG_DIR" <<'PY'
import os, sys
root = sys.argv[1]
bad = []
for dp, _, fns in os.walk(root):
    for fn in fns:
        p = os.path.join(dp, fn)
        with open(p, "rb") as f:
            if b"\r" in f.read():
                bad.append(p)
if bad:
    print("CRLF found in:", bad, file=sys.stderr)
    sys.exit(1)
PY
pass "zero CR/CRLF bytes in luci-app-netguard/"

# 3. JS syntax check + LuCI jsmin compatibility check
node --check "$JS_VIEW" || fail "node --check failed on overview.js"
python - "$JS_VIEW" <<'PY' > "$ROOT_DIR/.tmp_min.js"
import sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    src = f.read()
for bad_tok in ["`", "?.", "??"]:
    if bad_tok in src:
        print(f"Disallowed token for LuCI jsmin safety: {bad_tok}", file=sys.stderr)
        sys.exit(1)
out = []
i = 0
n = len(src)
while i < n:
    c = src[i]
    if c in ("'", '"'):
        q = c
        out.append(c)
        i += 1
        while i < n:
            ch = src[i]
            out.append(ch)
            i += 1
            if ch == "\\" and i < n:
                out.append(src[i])
                i += 1
            elif ch == q:
                break
    elif c == "/" and i + 1 < n and src[i + 1] == "/":
        while i < n and src[i] != "\n":
            i += 1
    elif c == "/" and i + 1 < n and src[i + 1] == "*":
        i += 2
        while i + 1 < n and not (src[i] == "*" and src[i + 1] == "/"):
            i += 1
        i += 2
    else:
        out.append(c)
        i += 1
sys.stdout.write("".join(out))
PY
node --check "$ROOT_DIR/.tmp_min.js" || { rm -f "$ROOT_DIR/.tmp_min.js"; fail "minified JS syntax check failed"; }
rm -f "$ROOT_DIR/.tmp_min.js"
pass "overview.js syntax & jsmin-safe check"

# 4. JSON validation & rpcd/ACL parity
python - "$RPCD" "$ACL_JSON" "$MENU_JSON" <<'PY'
import json, subprocess, sys
rpcd_path, acl_path, menu_path = sys.argv[1:4]
with open(acl_path, "r", encoding="utf-8") as f:
    acl = json.load(f)
with open(menu_path, "r", encoding="utf-8") as f:
    menu = json.load(f)
assert "admin/network/netguard" in menu
out = subprocess.check_output(["sh", rpcd_path, "list"], text=True)
methods = set(json.loads(out).keys())
acl_read = set(acl["luci-app-netguard"]["read"]["ubus"]["luci.netguard"])
acl_write = set(acl["luci-app-netguard"]["write"]["ubus"]["luci.netguard"])
assert methods == (acl_read | acl_write), f"Method mismatch: {methods} vs {acl_read | acl_write}"
PY
pass "rpcd list schema matches acl.d and menu.d"

# 5. End-to-end simulation with fast pure-POSIX mocks
TMP_SIM="$(mktemp -d)"
trap 'rm -rf "$TMP_SIM"' EXIT
MOCK_BIN="$TMP_SIM/bin"
STATE_DIR="$TMP_SIM/state"
SYS_NET="$TMP_SIM/sys_net"
IPT_DIR="$TMP_SIM/ipt"
mkdir -p "$MOCK_BIN" "$STATE_DIR" "$SYS_NET/eth0" "$SYS_NET/br-lan" "$IPT_DIR"
printf '00:11:22:33:44:55\n' > "$SYS_NET/eth0/address"
printf '00:11:22:33:44:55\n' > "$SYS_NET/br-lan/address"

UCI_FILE="$TMP_SIM/uci.txt"
cat > "$UCI_FILE" <<'EOF'
network.lan=interface
network.lan.device='br-lan'
dhcp.h1=host
dhcp.h1.mac='aa:bb:cc:dd:ee:02'
dhcp.h1.ip='192.168.31.116'
dhcp.h1.name='Desktop-PC'
netguard.global=global
netguard.global.enabled='1'
netguard.global.block_proxy='0'
EOF

cat > "$MOCK_BIN/uci" <<'EOF'
#!/bin/sh
db="$MOCK_UCI_FILE"
if [ "${1:-}" = "-q" ]; then
	shift
fi
cmd="${1:-}"
shift || true

case "$cmd" in
	show)
		pkg="$1"
		awk -v p="$pkg." 'index($0, p) == 1 { print; found = 1 } END { exit(found ? 0 : 1) }' "$db"
		;;
	get)
		key="$1"
		awk -F'=' -v k="$key" '
			$1 == k {
				v = substr($0, length(k) + 2)
				if (substr(v, 1, 1) == "\x27" && substr(v, length(v), 1) == "\x27") {
					v = substr(v, 2, length(v) - 2)
				}
				print v
				found = 1
				exit
			}
			END { exit(found ? 0 : 1) }
		' "$db"
		;;
	add)
		pkg="$1"; stype="$2"
		n=1
		while grep -q "^${pkg}\.cfg000${n}=" "$db" 2>/dev/null || grep -q "^${pkg}\.cfg00${n}=" "$db" 2>/dev/null; do
			n=$((n + 1))
		done
		sec="$(printf 'cfg%04d' "$n")"
		printf '%s.%s=%s\n' "$pkg" "$sec" "$stype" >> "$db"
		printf '%s\n' "$sec"
		;;
	set)
		lhs="${1%%=*}"
		rhs="${1#*=}"
		awk -v lhs="$lhs" -v rhs="$rhs" '
			BEGIN {
				dots = gsub(/\./, ".", lhs)
				out_line = (dots == 1 ? lhs "=" rhs : lhs "=\x27" rhs "\x27")
			}
			{
				eq = index($0, "=")
				if (eq > 0 && substr($0, 1, eq - 1) == lhs) {
					if (!done) { print out_line; done = 1 }
					next
				}
				print
			}
			END {
				if (!done) print out_line
			}
		' "$db" > "$db.tmp" && mv "$db.tmp" "$db"
		;;
	delete)
		key="$1"
		awk -v k="$key" '
			BEGIN { dots = gsub(/\./, ".", k) }
			{
				eq = index($0, "=")
				lhs = (eq > 0 ? substr($0, 1, eq - 1) : $0)
				if (dots == 1) {
					if (lhs == k || index(lhs, k ".") == 1) { hit = 1; next }
				} else {
					if (lhs == k) { hit = 1; next }
				}
				print
			}
			END { exit(hit ? 0 : 1) }
		' "$db" > "$db.tmp" && mv "$db.tmp" "$db"
		;;
	commit)
		exit 0
		;;
	*)
		exit 1
		;;
esac
EOF
chmod +x "$MOCK_BIN/uci"

# Initialize base iptables chains and counters
: > "$IPT_DIR/filter__FORWARD"
: > "$IPT_DIR/filter__forwarding_rule"
: > "$IPT_DIR/mangle__PREROUTING"
: > "$IPT_DIR/mangle__POSTROUTING"
: > "$IPT_DIR/filter6__FORWARD"
: > "$IPT_DIR/filter6__forwarding_rule"
CNT_FILE="$TMP_SIM/counters.txt"
cat > "$CNT_FILE" <<'EOF'
up|192.168.31.115|1000
dn|192.168.31.115|2000
up|192.168.31.116|5000
dn|192.168.31.116|8000
EOF

cat > "$MOCK_BIN/iptables" <<'EOF'
#!/bin/sh
tbl="filter"
[ "${MOCK_IS_V6:-0}" = "1" ] && tbl="filter6"

while [ $# -gt 0 ]; do
	case "$1" in
		-w) shift 2 ;;
		-t) tbl="$2"; shift 2 ;;
		*) break ;;
	esac
done

[ $# -gt 0 ] || exit 0
if [ "$1" = "-L" ] && [ "${2:-}" = "-n" ]; then
	exit 0
fi

op="$1"
ch="${2:-}"
cf="$MOCK_IPT_DIR/${tbl}__${ch}"

case "$op" in
	-nL)
		[ -f "$cf" ] || exit 1
		printf 'Chain %s (0 references)\n' "$ch"
		cat "$cf"
		;;
	-nvxL)
		[ -f "$cf" ] || exit 1
		printf 'Chain %s (0 references)\n' "$ch"
		printf '    pkts      bytes prot opt in     out     source               destination\n'
		awk -F'|' -v ch="$ch" -v cntf="$MOCK_CNT_FILE" '
			BEGIN {
				while ((getline l < cntf) > 0) {
					split(l, a, "|")
					cnt[a[1] "|" a[2]] = a[3] + 0
				}
			}
			{
				n = split($0, t, " ")
				ip = ""
				if (ch == "NETGUARD_ACCT_UP") {
					for (i = 1; i < n; i++) if (t[i] == "-s") ip = t[i + 1]
					if (ip != "") printf "      10      %d all  --  *      *       %s            0.0.0.0/0\n", cnt["up|" ip]+0, ip
				} else if (ch == "NETGUARD_ACCT_DN") {
					for (i = 1; i < n; i++) if (t[i] == "-d") ip = t[i + 1]
					if (ip != "") printf "      10      %d all  --  *      *       0.0.0.0/0            %s\n", cnt["dn|" ip]+0, ip
				}
			}
		' "$cf"
		;;
	-S)
		[ -f "$cf" ] || exit 1
		while IFS= read -r line; do
			printf -- '-A %s %s\n' "$ch" "$line"
		done < "$cf"
		;;
	-N)
		[ -f "$cf" ] && exit 1
		: > "$cf"
		;;
	-F)
		[ -f "$cf" ] && : > "$cf"
		;;
	-Z)
		if [ "$ch" = "NETGUARD_ACCT_UP" ]; then
			awk -F'|' '$1=="up"{print $1"|"$2"|0"; next}{print}' "$MOCK_CNT_FILE" > "$MOCK_CNT_FILE.tmp" && mv "$MOCK_CNT_FILE.tmp" "$MOCK_CNT_FILE"
		elif [ "$ch" = "NETGUARD_ACCT_DN" ]; then
			awk -F'|' '$1=="dn"{print $1"|"$2"|0"; next}{print}' "$MOCK_CNT_FILE" > "$MOCK_CNT_FILE.tmp" && mv "$MOCK_CNT_FILE.tmp" "$MOCK_CNT_FILE"
		fi
		;;
	-X)
		rm -f "$cf"
		;;
	-A)
		shift 2
		printf '%s\n' "$*" >> "$cf"
		;;
	-I)
		shift 2
		pos=1
		case "${1:-}" in
			[0-9]*) pos="$1"; shift ;;
		esac
		rule="$*"
		[ -f "$cf" ] || : > "$cf"
		awk -v pos="$pos" -v r="$rule" '
			BEGIN { ins = 0 }
			NR == pos { print r; ins = 1 }
			{ print }
			END { if (!ins) print r }
		' "$cf" > "$cf.tmp" && mv "$cf.tmp" "$cf"
		;;
	-C)
		[ -f "$cf" ] || exit 1
		shift 2
		grep -Fxq "$*" "$cf"
		;;
	-D)
		[ -f "$cf" ] || exit 1
		shift 2
		awk -v r="$*" '
			!done && $0 == r { done = 1; next }
			{ print }
			END { exit(done ? 0 : 1) }
		' "$cf" > "$cf.tmp"
		rc=$?
		if [ "$rc" -eq 0 ]; then
			mv "$cf.tmp" "$cf"
		else
			rm -f "$cf.tmp"
			exit 1
		fi
		;;
esac
EOF
chmod +x "$MOCK_BIN/iptables"

cat > "$MOCK_BIN/ip6tables" <<'EOF'
#!/bin/sh
MOCK_IS_V6=1 exec "$(dirname "$0")/iptables" "$@"
EOF
chmod +x "$MOCK_BIN/ip6tables"

CT_LOG="$TMP_SIM/conntrack.log"
: > "$CT_LOG"
cat > "$MOCK_BIN/conntrack" <<'EOF'
#!/bin/sh
echo "$*" >> "$MOCK_CT_LOG"
exit 0
EOF
chmod +x "$MOCK_BIN/conntrack"

SCENARIO_FILE="$TMP_SIM/scenario"
printf 'x96' > "$SCENARIO_FILE"
cat > "$MOCK_BIN/ip" <<'EOF'
#!/bin/sh
sc="$(cat "$MOCK_SCENARIO_FILE")"
if [ "$sc" = "x96" ] || [ "$sc" = "x96_extra" ]; then
	case "$*" in
		"-4 addr show dev br-lan"|"-4 addr show")
			printf '2: br-lan: <BROADCAST,MULTICAST,UP>\n    inet 192.168.31.2/24 brd 192.168.31.255 scope global br-lan\n'
			;;
		"-4 route show default")
			printf 'default via 10.0.0.1 dev pppoe-wan\n'
			;;
		"-4 neigh show")
			printf '192.168.31.115 dev br-lan lladdr aa:bb:cc:dd:ee:01 REACHABLE\n'
			printf '192.168.31.116 dev br-lan lladdr aa:bb:cc:dd:ee:02 REACHABLE\n'
			printf '192.168.31.200 dev br-lan lladdr aa:bb:cc:dd:ee:09 FAILED\n'
			if [ "$sc" = "x96_extra" ]; then
				printf '192.168.31.130 dev br-lan lladdr aa:bb:cc:dd:ee:99 REACHABLE\n'
			fi
			;;
	esac
else
	case "$*" in
		"-4 addr show dev eth0"|"-4 addr show dev br-lan"|"-4 addr show")
			printf '2: eth0: <BROADCAST,MULTICAST,UP>\n    inet 192.168.3.2/24 brd 192.168.3.255 scope global eth0\n'
			;;
		"-4 route show default")
			printf 'default via 192.168.3.1 dev eth0\n'
			;;
		"-4 neigh show")
			printf '192.168.3.1 dev eth0 lladdr aa:bb:cc:dd:ee:fe REACHABLE\n'
			printf '192.168.3.50 dev eth0 lladdr aa:bb:cc:dd:ee:03 STALE\n'
			;;
	esac
fi
EOF
chmod +x "$MOCK_BIN/ip"

LEASES="$TMP_SIM/dhcp.leases"
printf '1900000000 aa:bb:cc:dd:ee:01 192.168.31.115 Kids-Phone 01:aa\n' > "$LEASES"
ARP_F="$TMP_SIM/arp"
: > "$ARP_F"
NF_CT="$TMP_SIM/nf_conntrack"
printf 'ipv4     2 tcp      6 431999 ESTABLISHED src=192.168.31.115 dst=1.1.1.1 sport=51234 dport=443\n' > "$NF_CT"

export MOCK_UCI_FILE="$UCI_FILE"
export MOCK_IPT_DIR="$IPT_DIR"
export MOCK_CNT_FILE="$CNT_FILE"
export MOCK_CT_LOG="$CT_LOG"
export MOCK_SCENARIO_FILE="$SCENARIO_FILE"
export NETGUARD_UCI="$MOCK_BIN/uci"
export NETGUARD_IPTABLES="$MOCK_BIN/iptables"
export NETGUARD_IP6TABLES="$MOCK_BIN/ip6tables"
export NETGUARD_CONNTRACK="$MOCK_BIN/conntrack"
export NETGUARD_IP="$MOCK_BIN/ip"
export NETGUARD_STATE_DIR="$STATE_DIR"
export NETGUARD_LEASE_FILES="$LEASES"
export NETGUARD_ARP_FILE="$ARP_F"
export NETGUARD_NF_CONNTRACK_FILE="$NF_CT"
export NETGUARD_SYS_NET="$SYS_NET"
export NETGUARD_CTL="$CTL"
export NETGUARD_TEST_MODE=1

# 5a. X96 Max+ device discovery (hostname, MAC, IPv4, no conn field)
export NETGUARD_NOW_EPOCH="$(python -c "import calendar; print(calendar.timegm((2026,12,8,23,59,0,0,0,0)))")"
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d["online_count"] == 2
assert "wifi_present" not in d
by_mac = {x["mac"]: x for x in d["devices"]}
assert "conn" not in by_mac["aa:bb:cc:dd:ee:01"]
assert by_mac["aa:bb:cc:dd:ee:01"]["hostname"] == "Kids-Phone"
assert by_mac["aa:bb:cc:dd:ee:01"]["ip"] == "192.168.31.115"
assert by_mac["aa:bb:cc:dd:ee:02"]["hostname"] == "Desktop-PC"
assert by_mac["aa:bb:cc:dd:ee:02"]["ip"] == "192.168.31.116"
assert by_mac["aa:bb:cc:dd:ee:09"]["online"] is False
PY
pass "X96 Max+ device discovery (hostname, MAC, IPv4, static DHCP host)"

# Add 00:00 - 08:00 block rule
res="$(printf '{"mac":"aa:bb:cc:dd:ee:01","enabled":true,"mode":"block","days":"1 2 3 4 5 6 7","start":"00:00","stop":"08:00","note":"night"}' | sh "$RPCD" call save_rule)"
python - "$res" <<'PY'
import json, sys
assert json.loads(sys.argv[1])["ok"] is True
PY

# At 23:59 -> NOT blocked
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" "$IPT_DIR/filter__NETGUARD_BLK" <<'PY'
import json, os, sys
d = json.loads(sys.argv[1])
by_mac = {x["mac"]: x for x in d["devices"]}
assert by_mac["aa:bb:cc:dd:ee:01"]["blocked"] is False
assert os.path.getsize(sys.argv[2]) == 0
PY
pass "23:59 before 00:00-08:00 window stays unblocked"

# At 00:00 -> BLOCKED + conntrack -D + ipv6 block (mangle NETGUARD_PRE absent by default)
export NETGUARD_NOW_EPOCH="$(python -c "import calendar; print(calendar.timegm((2026,12,9,0,0,5,0,0,0)))")"
"$CTL" sync
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" "$IPT_DIR" "$CT_LOG" <<'PY'
import json, os, sys
d = json.loads(sys.argv[1])
assert d["block_proxy"] is False
by_mac = {x["mac"]: x for x in d["devices"]}
assert by_mac["aa:bb:cc:dd:ee:01"]["blocked"] is True
assert by_mac["aa:bb:cc:dd:ee:01"]["reason"] == "schedule_block"
ipt_dir = sys.argv[2]
assert open(os.path.join(ipt_dir, "filter__forwarding_rule")).read().splitlines()[0] == "-j NETGUARD_BLK"
assert open(os.path.join(ipt_dir, "filter__FORWARD")).read().splitlines()[0] == "-j NETGUARD_BLK"
blk = open(os.path.join(ipt_dir, "filter__NETGUARD_BLK")).read()
assert "aa:bb:cc:dd:ee:01" in blk and "192.168.31.115" in blk
assert not os.path.exists(os.path.join(ipt_dir, "mangle__NETGUARD_PRE"))
assert os.path.getsize(os.path.join(ipt_dir, "filter6__NETGUARD_BLK6")) > 0
ct = open(sys.argv[3]).read()
assert "-D -s 192.168.31.115" in ct and "-D -d 192.168.31.115" in ct
PY
printf '{"enabled":true,"block_proxy":true}' | sh "$RPCD" call set_global >/dev/null
[ -s "$IPT_DIR/mangle__NETGUARD_PRE" ] || fail "block_proxy=true did not populate NETGUARD_PRE"
printf '{"enabled":true,"block_proxy":false}' | sh "$RPCD" call set_global >/dev/null
[ ! -e "$IPT_DIR/mangle__NETGUARD_PRE" ] || fail "block_proxy=false did not remove NETGUARD_PRE"
pass "00:00 blocks via forwarding_rule + conntrack -D + IPv6 (optional Redirect toggle verified)"

# At 08:00 -> AUTOMATICALLY RESTORED
export NETGUARD_NOW_EPOCH="$(python -c "import calendar; print(calendar.timegm((2026,12,9,8,0,5,0,0,0)))")"
"$CTL" sync
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" "$IPT_DIR" <<'PY'
import json, os, sys
d = json.loads(sys.argv[1])
by_mac = {x["mac"]: x for x in d["devices"]}
assert by_mac["aa:bb:cc:dd:ee:01"]["blocked"] is False
ipt_dir = sys.argv[2]
assert os.path.getsize(os.path.join(ipt_dir, "filter__NETGUARD_BLK")) == 0
assert not os.path.exists(os.path.join(ipt_dir, "mangle__NETGUARD_PRE"))
assert os.path.getsize(os.path.join(ipt_dir, "filter6__NETGUARD_BLK6")) == 0
PY
pass "08:00 automatically restores internet and clears DROP chains"

# 5b. Manual temporary allow inside block window
export NETGUARD_NOW_EPOCH="$(python -c "import calendar; print(calendar.timegm((2026,12,9,2,30,0,0,0,0)))")"
"$CTL" sync
printf '{"mac":"aa:bb:cc:dd:ee:01","override":"force_allow"}' | sh "$RPCD" call set_device >/dev/null
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" "$IPT_DIR/filter__NETGUARD_BLK" <<'PY'
import json, os, sys
d = json.loads(sys.argv[1])
by_mac = {x["mac"]: x for x in d["devices"]}
assert by_mac["aa:bb:cc:dd:ee:01"]["blocked"] is False
assert by_mac["aa:bb:cc:dd:ee:01"]["override"] == "force_allow"
assert os.path.getsize(sys.argv[2]) == 0
PY
printf '{"mac":"aa:bb:cc:dd:ee:01","override":"auto"}' | sh "$RPCD" call set_device >/dev/null
pass "temporary allow overrides block window and restores cleanly"

# 5c. Cross-midnight weekday rule (Friday 23:00 - Saturday 07:00)
printf '{"mac":"aa:bb:cc:dd:ee:02","enabled":true,"mode":"block","days":"5","start":"23:00","stop":"07:00","note":"fri"}' | sh "$RPCD" call save_rule >/dev/null
export NETGUARD_NOW_EPOCH="$(python -c "import calendar; print(calendar.timegm((2026,12,12,6,30,0,0,0,0)))")"
"$CTL" sync
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
by_mac = {x["mac"]: x for x in d["devices"]}
assert by_mac["aa:bb:cc:dd:ee:02"]["blocked"] is True
PY
export NETGUARD_NOW_EPOCH="$(python -c "import calendar; print(calendar.timegm((2026,12,12,7,0,1,0,0,0)))")"
"$CTL" sync
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
by_mac = {x["mac"]: x for x in d["devices"]}
assert by_mac["aa:bb:cc:dd:ee:02"]["blocked"] is False
PY
pass "cross-midnight weekday boundary (Fri 23:00 -> Sat 07:00)"

# 5d. Phicomm N1 side router (no DHCP leases, gateway protected)
printf 'n1' > "$SCENARIO_FILE"
: > "$LEASES"
printf 'ipv4     2 tcp      6 431999 ESTABLISHED src=192.168.3.50 dst=8.8.8.8 sport=50000 dport=443\n' > "$NF_CT"
rm -rf "$SYS_NET/br-lan"
printf '{"mac":"aa:bb:cc:dd:ee:fe","override":"force_block"}' | sh "$RPCD" call set_device >/dev/null
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" "$IPT_DIR/filter__NETGUARD_BLK" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
by_mac = {x["mac"]: x for x in d["devices"]}
assert by_mac["aa:bb:cc:dd:ee:03"]["online"] is True
assert by_mac["aa:bb:cc:dd:ee:03"]["ip"] == "192.168.3.50"
gw = by_mac["aa:bb:cc:dd:ee:fe"]
assert gw["protected"] is True and gw["protect_role"] == "gateway"
assert gw["blocked"] is False
assert "aa:bb:cc:dd:ee:fe" not in open(sys.argv[2]).read()
PY
pass "Phicomm N1 side-router discovery & gateway lockout protection"

# 5e. Traffic counter accumulation across firewall reset & reset_traffic
printf 'x96' > "$SCENARIO_FILE"
"$CTL" sync
cat > "$CNT_FILE" <<'EOF'
up|192.168.31.115|300
dn|192.168.31.115|400
up|192.168.31.116|5000
dn|192.168.31.116|8000
EOF
"$CTL" sync
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
by_mac = {x["mac"]: x for x in d["devices"]}
assert by_mac["aa:bb:cc:dd:ee:01"]["tx_bytes"] == 1300, by_mac["aa:bb:cc:dd:ee:01"]
assert by_mac["aa:bb:cc:dd:ee:01"]["rx_bytes"] == 2400, by_mac["aa:bb:cc:dd:ee:01"]
PY
printf '{"mac":"all"}' | sh "$RPCD" call reset_traffic >/dev/null
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
by_mac = {x["mac"]: x for x in d["devices"]}
assert by_mac["aa:bb:cc:dd:ee:01"]["tx_bytes"] == 0
assert by_mac["aa:bb:cc:dd:ee:01"]["rx_bytes"] == 0
PY
pass "traffic accumulation across counter reset + reset_traffic"

# 5f. Global preferences persistence (Save vs Save & Apply)
printf '{"enabled":true,"block_proxy":false,"boot_delay":"120","sync_interval":"7200","only_online":false,"web_refresh":"60","apply":false}' | sh "$RPCD" call set_global >/dev/null
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
assert d["boot_delay"] == 120
assert d["sync_interval"] == 7200
assert d["only_online"] is False
assert d["web_refresh"] == 60
PY
printf '{"enabled":true,"block_proxy":false,"boot_delay":"60","sync_interval":"3600","only_online":true,"web_refresh":"0","apply":true}' | sh "$RPCD" call set_global >/dev/null
pass "global settings persistence (boot_delay, sync_interval, only_online, web_refresh)"

# 5g. Event-driven daemon sleep calculation (next_sleep)
export NETGUARD_NOW_EPOCH="$(python -c "import calendar; print(calendar.timegm((2026,12,9,12,0,0,0,0,0)))")"
ns1="$("$CTL" next_sleep)"
[ "$ns1" = "3600" ] || fail "Expected next_sleep=3600 at 12:00, got $ns1"
export NETGUARD_NOW_EPOCH="$(python -c "import calendar; print(calendar.timegm((2026,12,9,23,50,10,0,0,0)))")"
ns2="$("$CTL" next_sleep)"
[ "$ns2" = "591" ] || fail "Expected next_sleep=591 at 23:50:10 before 00:00, got $ns2"
pass "event-driven daemon next_sleep (3600s idle, 591s before 00:00 boundary)"

# 5h. Manual device addition (MAC+IP and IP-only) + auto-merge on online + delete_device
export NETGUARD_NOW_EPOCH="$(python -c "import calendar; print(calendar.timegm((2026,12,9,2,0,0,0,0,0)))")"
printf '{"name":"Kid-Tablet","mac":"AA-BB-CC-DD-EE-77","ip":"192.168.31.125"}' | sh "$RPCD" call add_device >/dev/null
printf '{"name":"Smart-TV","mac":"","ip":"192.168.31.130"}' | sh "$RPCD" call add_device >/dev/null
printf '{"key":"ip:192.168.31.130","enabled":true,"mode":"block","days":"1 2 3 4 5 6 7","start":"00:00","stop":"08:00","note":"tv"}' | sh "$RPCD" call save_rule >/dev/null
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" "$IPT_DIR/filter__NETGUARD_BLK" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
by_key = {x["key"]: x for x in d["devices"]}
assert by_key["aa:bb:cc:dd:ee:77"]["manual"] is True and by_key["aa:bb:cc:dd:ee:77"]["online"] is False
assert by_key["ip:192.168.31.130"]["manual"] is True and by_key["ip:192.168.31.130"]["blocked"] is True
assert "192.168.31.130" in open(sys.argv[2]).read()
PY
printf 'x96_extra' > "$SCENARIO_FILE"
"$CTL" sync
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
by_key = {x["key"]: x for x in d["devices"]}
assert "ip:192.168.31.130" not in by_key
tv = by_key["aa:bb:cc:dd:ee:99"]
assert tv["online"] is True and tv["hostname"] == "Smart-TV" and tv["rule_count"] == 1 and tv["blocked"] is True
PY
printf '{"key":"aa:bb:cc:dd:ee:77"}' | sh "$RPCD" call delete_device >/dev/null
printf '{"key":"aa:bb:cc:dd:ee:99"}' | sh "$RPCD" call delete_device >/dev/null
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
by_key = {x["key"]: x for x in d["devices"]}
assert "aa:bb:cc:dd:ee:77" not in by_key
tv = by_key["aa:bb:cc:dd:ee:99"]
assert tv["online"] is True and tv["manual"] is False and tv["rule_count"] == 0 and tv["blocked"] is False
PY
printf 'x96' > "$SCENARIO_FILE"
st="$(printf '{}' | sh "$RPCD" call get_status)"
python - "$st" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
keys = {x["key"] for x in d["devices"]}
assert "aa:bb:cc:dd:ee:77" not in keys and "aa:bb:cc:dd:ee:99" not in keys
PY
pass "manual add_device (MAC & IP-only), auto-merge on online, and delete_device"

# 5i. Cleanup check
"$CTL" cleanup
[ ! -e "$IPT_DIR/filter__NETGUARD_BLK" ] || fail "NETGUARD_BLK still exists"
[ ! -e "$IPT_DIR/mangle__NETGUARD_PRE" ] || fail "NETGUARD_PRE still exists"
[ ! -e "$IPT_DIR/mangle__NETGUARD_ACCT_UP" ] || fail "NETGUARD_ACCT_UP still exists"
[ ! -e "$IPT_DIR/mangle__NETGUARD_ACCT_DN" ] || fail "NETGUARD_ACCT_DN still exists"
[ ! -e "$IPT_DIR/filter6__NETGUARD_BLK6" ] || fail "NETGUARD_BLK6 still exists"
pass "cleanup removes all custom iptables/ip6tables jumps and chains"

# 6. Verify IPK package structure if built
IPK="$ROOT_DIR/dist/luci-app-netguard_1.1.0_all.ipk"
if [ -f "$IPK" ]; then
	python - "$IPK" <<'PY'
import io, sys, tarfile
with tarfile.open(sys.argv[1], "r:gz") as outer:
    names = outer.getnames()
    for req in ["./debian-binary", "./control.tar.gz", "./data.tar.gz"]:
        assert req in names, f"Missing {req} in ipk"
    data_bytes = outer.extractfile("./data.tar.gz").read()
    with tarfile.open(fileobj=io.BytesIO(data_bytes), mode="r:gz") as dt:
        modes = {m.name: m.mode & 0o777 for m in dt.getmembers()}
        for exe in [
            "./etc/init.d/netguard",
            "./etc/hotplug.d/firewall/90-netguard",
            "./etc/uci-defaults/99-luci-app-netguard",
            "./usr/libexec/rpcd/luci.netguard",
            "./usr/sbin/netguard-ctl",
        ]:
            assert modes.get(exe) == 0o755, f"Expected 0755 on {exe}, got {oct(modes.get(exe, 0))}"
        assert "./www/luci-static/resources/view/netguard/overview.js" in modes
PY
	pass "dist/luci-app-netguard_1.1.0_all.ipk archive & 0755 permissions verified"
else
	fail "Missing built ipk: $IPK"
fi

echo "ALL TESTS PASSED"
