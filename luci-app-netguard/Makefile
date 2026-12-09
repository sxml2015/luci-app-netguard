#
# Copyright (C) 2026 sxml2015
#
# This is free software, licensed under the GNU General Public License v2.
#

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-netguard
PKG_VERSION:=1.1.0
PKG_RELEASE:=1

PKG_MAINTAINER:=sxml2015 <sxml2015@users.noreply.github.com>
PKG_LICENSE:=GPL-2.0-only
PKG_LICENSE_FILES:=LICENSE

LUCI_TITLE:=LuCI support for NetGuard Device & Time Control
LUCI_DESCRIPTION:=Online device monitor (hostname, MAC, IPv4, traffic) and scheduled internet access control for fw3/iptables.
LUCI_DEPENDS:=+luci-base +rpcd +iptables +conntrack
LUCI_PKGARCH:=all

define Build/Prepare/luci-app-netguard
	chmod 0755 \
		$(PKG_BUILD_DIR)/root/etc/init.d/netguard \
		$(PKG_BUILD_DIR)/root/etc/hotplug.d/firewall/90-netguard \
		$(PKG_BUILD_DIR)/root/etc/uci-defaults/99-luci-app-netguard \
		$(PKG_BUILD_DIR)/root/usr/libexec/rpcd/luci.netguard \
		$(PKG_BUILD_DIR)/root/usr/sbin/netguard-ctl
endef

define Package/luci-app-netguard/conffiles
/etc/config/netguard
endef

define Package/luci-app-netguard/postinst
#!/bin/sh
if [ -z "$${IPKG_INSTROOT}" ]; then
	if [ -x /etc/uci-defaults/99-luci-app-netguard ]; then
		/bin/sh /etc/uci-defaults/99-luci-app-netguard && rm -f /etc/uci-defaults/99-luci-app-netguard
	fi
	rm -f /tmp/luci-indexcache.*
	rm -rf /tmp/luci-modulecache/
	/etc/init.d/rpcd reload 2>/dev/null || true
fi
exit 0
endef

define Package/luci-app-netguard/prerm
#!/bin/sh
if [ -z "$${IPKG_INSTROOT}" ]; then
	/etc/init.d/netguard stop 2>/dev/null || true
	/etc/init.d/netguard disable 2>/dev/null || true
	/usr/sbin/netguard-ctl cleanup 2>/dev/null || true
fi
exit 0
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
