#!/usr/bin/env bash
set -euo pipefail

uid=$1

# Private, shared and link-local ranges, and the host agent of Azure: https://learn.microsoft.com/azure/virtual-network/what-is-ip-address-168-63-129-16
for range in 10.0.0.0/8 100.64.0.0/10 168.63.129.16/32 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16; do
  iptables -I OUTPUT -m owner --uid-owner "$uid" -d "$range" -j REJECT
done
for range in fc00::/7 fe80::/10; do
  ip6tables -I OUTPUT -m owner --uid-owner "$uid" -d "$range" -j REJECT
done
