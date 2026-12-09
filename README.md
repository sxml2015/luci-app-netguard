# luci-app-netguard

适用于 OpenWrt / LEDE（`fw3 / iptables` + `LuCI openwrt-25.12`）的在线设备监控与定时联网控制插件。

## 功能特性

1. **上线与手动设备列表**（菜单：**网络 → 上网时间控制**）
   - 合并读取 `ip neigh`、`/proc/net/arp`、DHCP 租约、`/etc/config/dhcp` 静态主机与 `nf_conntrack` 活跃连接。
   - 同时适配 **主路由** 与 **旁路由**（旁路由无本地 DHCP 租约时也能发现局域网设备）。
   - 支持点击 **「+ 添加设备」** 主动添加离线设备（填写主机名、MAC、IPv4），与列表现有设备同等管理；上线后自动合并并回填 MAC。
   - 列表显示：**主机名**（支持备注）、**MAC 地址**、**IPv4 地址**、**流量情况**（实时速率 + 累计流量）、**状态与定时规则**、**操作**。
   - 自动识别并保护路由本机与上级默认网关，防止误封导致管理断联。
2. **定时联网控制与低功耗设计**
   - 支持**断网时段**（如 `00:00 - 08:00` 禁止联网，到 `08:00` 自动恢复）和**允许时段**。
   - 支持按星期（每天 / 工作日 / 周末 / 自定义星期一至日）及**跨零点时段**（如 `23:00 - 07:00`）。
   - 支持单设备多条规则、多设备批量设置，以及「按定时规则 / 立即断网 / 临时放行」快捷切换。
   - **低 CPU / 内存占用**：默认关闭网页自动刷新，后台按「下一条规则切换时刻 + 默认 60 分钟兜底巡检」精准休眠；平时不扫流量，仅打开网页时按需采集。
   - **开机错峰延迟**：服务末尾启动（`START=99`），路由器刚开机时默认延迟 `60` 秒再同步规则，错开启动高峰。
   - 页面底部提供原生 **「保存并应用 | 保存 | 重置」**，全部设置与规则持久化保存在 `/etc/config/netguard`。
3. **fw3 / iptables 深度适配**
   - 拦截链自动置顶于 `forwarding_rule` 与 `FORWARD` 链首，不受 TurboACC Flow Offloading 影响。
   - 进入断网时段立即执行双向 `conntrack -D`，强制切断已建立的长连接。
   - 默认不启用 `mangle PREROUTING` 拦截（OpenClash Fake-IP TUN 模式已走 `forwarding_rule`，无需重复拦截）；如使用 Redir-Host 端口转发代理，可在界面按需开启兼容开关。
   - 防火墙重载或服务重启后自动校准规则与链顺序。

## 兼容环境

- **固件源码**：`coolsnowwolf/lede`（`master` 分支）+ `LuCI openwrt-25.12`
- **防火墙后端**：`fw3`（`iptables` + `conntrack`）
- **已核对设备**：AMedia X96 Max+（`armsr/armv8`）、Phicomm N1（`armsr/armv8`）
- **软件包架构**：`LUCI_PKGARCH:=all`（纯 Shell + LuCI JS，不依赖任何 Wi-Fi 软件包，无需编译二进制）

## 源码目录结构

```text
luci-app-netguard/
├── luci-app-netguard/
│   ├── Makefile
│   ├── htdocs/luci-static/resources/view/netguard/overview.js
│   └── root/
│       ├── etc/config/netguard
│       ├── etc/init.d/netguard
│       ├── etc/hotplug.d/firewall/90-netguard
│       ├── etc/uci-defaults/99-luci-app-netguard
│       └── usr/
│           ├── libexec/rpcd/luci.netguard
│           ├── sbin/netguard-ctl
│           └── share/
│               ├── luci/menu.d/luci-app-netguard.json
│               └── rpcd/acl.d/luci-app-netguard.json
├── tools/build-ipk.py
├── tests/test-netguard.sh
├── LICENSE
└── README.md
```

## 固件编译接入方法

### 方式一：Actions-OpenWrt（`thirdparty.cfg` + `plugins.cfg`）

1. 在 `aarch64/Lede2512/thirdparty.cfg` 添加：
   ```text
   on  repo https://github.com/sxml2015/luci-app-netguard.git main package/luci-app-netguard luci-app-netguard:luci-app-netguard
   ```
2. 在 `aarch64/Lede2512/plugins.cfg` 添加：
   ```text
   on    luci-app-netguard
   ```

### 方式二：OpenWrt `feeds.conf.default`

1. 在 `feeds.conf.default` 添加：
   ```text
   src-git netguard https://github.com/sxml2015/luci-app-netguard.git;main
   ```
2. 更新并安装 feed：
   ```sh
   ./scripts/feeds update netguard
   ./scripts/feeds install -a -p netguard
   ```
3. 在 `make menuconfig` 中选中 `LuCI -> 3. Applications -> luci-app-netguard`。

### 方式三：直接克隆到 `package/`

```sh
git clone -b main https://github.com/sxml2015/luci-app-netguard.git package/luci-app-netguard
make package/luci-app-netguard/compile V=s
```

## 路由器直接安装 `.ipk`

将打包生成的 `luci-app-netguard_1.1.0_all.ipk` 上传到路由器的 `/tmp` 目录后执行：

```sh
opkg update
opkg install /tmp/luci-app-netguard_1.1.0_all.ipk
```

卸载命令：

```sh
opkg remove luci-app-netguard
```

## 命令行与 UCI 参考

- 手动同步一次规则：`netguard-ctl sync`
- 查看设备与状态 JSON：`netguard-ctl status_json`
- 清理全部防火墙规则：`netguard-ctl cleanup`
- 清零流量统计：`netguard-ctl reset_traffic all`
- 配置文件路径：`/etc/config/netguard`

## 开源协议

本项目基于 [GPL-2.0-only](LICENSE) 协议开源。
