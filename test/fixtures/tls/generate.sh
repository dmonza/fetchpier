#!/bin/sh
# Regenerates the TLS certificate fixtures of this directory (OpenSSL 3).
# Test-only material: the keys protect nothing. The expired certificates are
# expired on purpose (2020-01-01 to 2021-01-01); the CA stays valid until 2126.
# The CA key is not kept: regenerating replaces every file.
# dsa-2048-224-public.pem is a bare DSA public key (2048-bit p, 224-bit q) that
# keyInfoOf's test reads instead of generating DSA parameters at run time, whose
# duration grows with machine load; its private key is not kept.
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/new"
: > "$work/index.txt"
cat > "$work/ca.cnf" <<CNF
[ ca ]
default_ca = test
[ test ]
dir = $work
database = $work/index.txt
new_certs_dir = $work/new
rand_serial = yes
default_md = sha256
policy = any
copy_extensions = copy
unique_subject = no
[ any ]
commonName = supplied
[ req ]
distinguished_name = dn
prompt = no
[ dn ]
CN = unused
[ leaf ]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
[ root ]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
CNF

key() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 -out "$1"; }
csr() { openssl req -new -config "$work/ca.cnf" -key "$1" -subj "/CN=$2" -addext "subjectAltName=DNS:$2" -out "$3"; }
sign() { # <csr> <out> <start> <end> <extensions> [-selfsign -keyfile k | -cert ca -keyfile k]
  in=$1 out=$2 start=$3 end=$4 ext=$5
  shift 5
  openssl ca -batch -config "$work/ca.cnf" -notext -in "$in" -out "$out" \
    -startdate "$start" -enddate "$end" -extensions "$ext" "$@"
}

key "$work/ca.key"
openssl req -new -config "$work/ca.cnf" -key "$work/ca.key" -subj "/CN=Fetchpier Test CA" -out "$work/ca.csr"
sign "$work/ca.csr" ca.pem 20260101000000Z 21260101000000Z root -selfsign -keyfile "$work/ca.key"

key expired-self-signed.key
csr expired-self-signed.key localhost "$work/ss.csr"
sign "$work/ss.csr" expired-self-signed.pem 20200101000000Z 20210101000000Z leaf -selfsign -keyfile expired-self-signed.key

key expired-localhost.key
csr expired-localhost.key localhost "$work/lh.csr"
sign "$work/lh.csr" expired-localhost.pem 20200101000000Z 20210101000000Z leaf -cert ca.pem -keyfile "$work/ca.key"

key expired-other-host.key
csr expired-other-host.key other.example "$work/oh.csr"
sign "$work/oh.csr" expired-other-host.pem 20200101000000Z 20210101000000Z leaf -cert ca.pem -keyfile "$work/ca.key"

openssl genpkey -genparam -algorithm DSA -pkeyopt dsa_paramgen_bits:2048 -pkeyopt dsa_paramgen_q_bits:224 -out "$work/dsa.params"
openssl genpkey -paramfile "$work/dsa.params" -out "$work/dsa.key"
openssl pkey -in "$work/dsa.key" -pubout -out dsa-2048-224-public.pem
