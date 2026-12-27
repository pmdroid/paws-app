set -eu
cd "$(mktemp -d)"
for name in bun node; do
  if test "$name" = bun; then
    url='https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-1.4.4.tgz'
    hash='CHbbkmHVM28T1GFq+6GL4Ao4ujwwYwj1CxFFwEFzLanPfNsId9AhbIP0Q4reWuWBkGimUkoQygrK7Rgjtj3vog=='
  else
    url='https://registry.npmjs.org/node-linux-x64/-/node-linux-x64-26.9.0.tgz'
    hash='pS4RIjfmsVWgAlkmEtkf1PMwzy7xbc4VS4nqX3fz4lnWKGI2Veio5JZS69nu1BskrjnRJN2qJOFu1whq8uvjAA=='
  fi
  curl -fsS --retry 2 -o "$name.tar.gz" "$url"
  test "$(openssl dgst -sha512 -binary "$name.tar.gz" | openssl base64 -A)" = "$hash"
  tar xOf "$name.tar.gz" "package/bin/$name" > "$name"
  sudo install -m755 "$name" /opt/verification/"$name"
done
