#!/bin/sh
# One-shot setup for the shared data volume. Runs as root with only CHOWN and FOWNER.
# Gives each service one private directory: owned by its own UID, mode 0700.
set -eu

DATA_DIR="${DATA_DIR:-/data}"

chown 0:0 "$DATA_DIR"
chmod 0755 "$DATA_DIR"

make_private_dir() {
  dir="$DATA_DIR/$1"
  uid="$2"
  mkdir -p "$dir"
  chown "$uid:$uid" "$dir"
  chmod 0700 "$dir"
}

make_private_dir vault 1001
make_private_dir buyer 1002
make_private_dir provalpha 1003
make_private_dir provbeta 1004

ls -ln "$DATA_DIR"
