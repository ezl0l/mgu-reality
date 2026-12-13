#!/bin/sh
# Grant the BMW hotspot access only while Xray VPN owns the pairing listener.
set -eu

set_name=mgu_reality_import4
comment=mgu-reality-import
uids=/var/opt/public/oap/oap_12201/security/uids.txt

pairing_listens() {
    [ -r "$uids" ] && awk '
        FILENAME == ARGV[1] {
            split($0, item, "=")
            if (item[1] ~ /^[0-9]+$/ && item[2] ~ /^mgu_xray([2-9]|[1-9][0-9]+)?$/)
                allowed[item[1]] = 1
            next
        }
        $2 == "61DE10AC:45E5" && $4 == "0A" && $8 in allowed { found = 1 }
        END { exit !found }
    ' "$uids" /proc/net/tcp
}

grant() {
    if ! nft list set ip filter "$set_name" >/dev/null 2>&1; then
        nft -f - <<EOF
add set ip filter $set_name { type ipv4_addr; flags timeout; }
EOF
    fi
    if ! nft list chain ip filter input | grep -Fq "comment \"$comment\""; then
        nft -f - <<EOF
insert rule ip filter input iifname "wlan_bridge" ip saddr 172.16.222.96/27 ip daddr @$set_name tcp dport 17893 accept comment "$comment"
EOF
    fi
    nft -f - <<EOF
flush set ip filter $set_name
add element ip filter $set_name { 172.16.222.97 timeout 8s }
EOF
}

clear() {
    for handle in $(nft -a list chain ip filter input 2>/dev/null |
        awk -v tag="$comment" 'index($0, "comment \"" tag "\"") && $(NF-1) == "handle" && $NF ~ /^[0-9]+$/ { print $NF }'); do
        nft delete rule ip filter input handle "$handle" || :
    done
    if nft list set ip filter "$set_name" >/dev/null 2>&1; then
        nft delete set ip filter "$set_name" || :
    fi
}

trap 'clear; exit 0' INT TERM
active=0
while :; do
    if pairing_listens; then
        if grant; then active=1; fi
    elif [ "$active" = 1 ]; then
        clear
        active=0
    fi
    sleep 2
done
