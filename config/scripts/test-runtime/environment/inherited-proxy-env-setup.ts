// A developer shell's proxy would route unit-test HTTP through it instead of the suite's stubbed fetch; CI has none, so neither do the tests.
for (const name of [
  'http_proxy',
  'https_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'all_proxy',
  'ALL_PROXY',
  'ZCODE_HTTP_PROXY',
  'ZCODE_NO_PROXY'
]) {
  delete process.env[name]
}
