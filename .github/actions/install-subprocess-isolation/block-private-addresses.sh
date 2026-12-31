#!/usr/bin/env bash
set -euo pipefail

uid=$1
resolver_file=${2:-/etc/resolv.conf}

# Private, shared and link-local ranges, and the host agent of Azure: https://learn.microsoft.com/azure/virtual-network/what-is-ip-address-168-63-129-16
# The machine's own addresses and its resolver stay open: Ubicloud serves the Actions cache and DNS from private addresses.
for range in 10.0.0.0/8 100.64.0.0/10 168.63.129.16/32 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16; do
  iptables -I OUTPUT ! -o lo -m owner --uid-owner "$uid" -d "$range" -j REJECT
done
for range in fc00::/7 fe80::/10; do
  ip6tables -I OUTPUT ! -o lo -m owner --uid-owner "$uid" -d "$range" -j REJECT
done

while read -r key server _ || [[ -n $key ]]; do
  [[ $key == nameserver ]] || continue
  tool=iptables
  [[ $server != *:* ]] || tool=ip6tables
  for protocol in udp tcp; do
    "$tool" -I OUTPUT -m owner --uid-owner "$uid" -d "${server%%\%*}" -p "$protocol" --dport 53 -j ACCEPT
  done
done <"$resolver_file"
