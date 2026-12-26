#!/bin/sh
set -eu
# SQLite (DB + WAL/SHM) holds encrypted credentials; keep new files 0600 even
# on bind mounts with a permissive umask.
umask 077
exec node src/main.mjs
