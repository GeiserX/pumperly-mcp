"use strict";

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const https = require("node:https");
const { execFile, execFileSync } = require("node:child_process");
const { promisify } = require("node:util");
const crypto = require("node:crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { expectedSha256, download, getAssetName, install } = require("./postinstall.js");
const VERSION = require("./package.json").version;

const A = "a".repeat(64);
const B = "b".repeat(64);

test("expectedSha256 picks the exact asset line", () => {
  const text = [
    `${A}  pumperly-mcp_${VERSION}_linux_amd64.tar.gz.sbom.json`,
    `${B}  pumperly-mcp_${VERSION}_linux_amd64.tar.gz`,
    "",
  ].join("\n");
  assert.strictEqual(expectedSha256(text, `pumperly-mcp_${VERSION}_linux_amd64.tar.gz`), B);
});

test("expectedSha256 accepts CRLF lines and the binary-mode marker", () => {
  const text = `${A} *other.tar.gz\r\n${B} *pumperly-mcp.tar.gz\r\n`;
  assert.strictEqual(expectedSha256(text, "pumperly-mcp.tar.gz"), B);
  assert.throws(() => expectedSha256(`${B}pumperly-mcp.tar.gz\n`, "pumperly-mcp.tar.gz"), /no checksum/);
});

test("expectedSha256 stays linear on a line of many spaces", () => {
  // A backtracking regex takes quadratic time on this line (CodeQL js/polynomial-redos).
  const text = `${A}${" ".repeat(200_000)}x\u2028x\n${B}  pumperly-mcp.tar.gz\n`;
  const start = process.hrtime.bigint();
  assert.strictEqual(expectedSha256(text, "pumperly-mcp.tar.gz"), B);
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  assert.ok(ms < 1000, `took ${ms} ms`);
});

test("expectedSha256 throws when the asset is not listed", () => {
  assert.throws(() => expectedSha256(`${A}  other.tar.gz\n`, "pumperly-mcp.tar.gz"), /no checksum/);
});

test("getAssetName maps node platform names to goreleaser ones", () => {
  assert.strictEqual(getAssetName("win32", "x64"), `pumperly-mcp_${VERSION}_windows_amd64.zip`);
  assert.strictEqual(getAssetName("darwin", "arm64"), `pumperly-mcp_${VERSION}_darwin_arm64.tar.gz`);
  assert.throws(() => getAssetName("aix", "ppc64"), /Unsupported platform/);
});

test("download refuses plain http before any request", async () => {
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pmcp-test-")), "x");
  await assert.rejects(download("http://example.com/x.tar.gz", dest), /non-https/);
  assert.strictEqual(fs.existsSync(dest), false);
});

test("install refuses to run without the bundled checksums.txt", async (t) => {
  if (fs.existsSync(path.join(__dirname, "checksums.txt")) || fs.existsSync(path.join(__dirname, "bin"))) {
    t.skip("a packaged checkout; nothing to prove here");
    return;
  }
  await assert.rejects(install(), /checksums\.txt is missing/);
});

const loopback = Object.values(os.networkInterfaces()).flat()
  .find((a) => a.internal && (a.family === "IPv4" || a.family === 4)).address;

async function listen(t, server) {
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, loopback, resolve));
  t.after(() => server.close());
  return `${loopback}:${server.address().port}`;
}

// Isolate proxy settings and the temporary CA from the test runner.
async function downloadWithEnv(url, dest, env) {
  const script = `
    require("./postinstall.js").download(process.argv[1], process.argv[2])
      .then(hash => console.log(hash))
      .catch(err => { console.error(err.message); process.exitCode = 1; });
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", script, url, dest], {
    cwd: __dirname, env, timeout: 10000,
  });
  return stdout.trim();
}

test("download tunnels HTTPS and rechecks NO_PROXY on redirects", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmcp-proxy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  const dest = path.join(dir, "archive");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=fixture", "-addext", `subjectAltName=IP:${loopback}`, "-keyout", key, "-out", cert,
  ], { stdio: "ignore" });

  const origin = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    assert.strictEqual(req.headers["proxy-authorization"], undefined);
    if (req.url === "/start") res.writeHead(302, { Location: `https://${direct}/archive` });
    res.end("archive");
  });
  const direct = await listen(t, origin);
  const proxy = http.createServer();
  const connects = [];
  const auth = "fixture:" + crypto.randomBytes(8).toString("hex");
  proxy.on("connect", (req, socket) => {
    connects.push(req.url);
    assert.strictEqual(req.headers["proxy-authorization"], "Basic " + Buffer.from(auth).toString("base64"));
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    origin.emit("connection", socket);
  });
  const via = await listen(t, proxy);
  // The first port only speaks HTTP CONNECT, so direct HTTPS cannot work.
  const hash = await downloadWithEnv(`https://${via}/start`, dest, {
    HTTPS_PROXY: `http://${auth}@${via}`, NO_PROXY: direct, NODE_EXTRA_CA_CERTS: cert,
  });
  assert.deepStrictEqual(connects, [via]);
  assert.strictEqual(fs.readFileSync(dest, "utf8"), "archive");
  assert.strictEqual(hash, crypto.createHash("sha256").update("archive").digest("hex"));
});

test("download reports a rejected CONNECT for lowercase and npm proxy settings", async (t) => {
  const proxy = http.createServer();
  proxy.on("connect", (req, socket) => socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"));
  const via = await listen(t, proxy);
  for (const name of ["https_proxy", "npm_config_https_proxy", "npm_config_proxy"]) {
    await assert.rejects(downloadWithEnv(`https://${via}/archive`, os.devNull, {
      [name]: `http://${via}`,
    }), /proxy CONNECT failed: HTTP 407/);
  }
});

test("download names the proxy when it cannot be reached", async (t) => {
  const closed = http.createServer();
  const via = await listen(t, closed);
  await new Promise((resolve) => closed.close(resolve));
  await assert.rejects(downloadWithEnv(`https://${via}/archive`, os.devNull, {
    HTTPS_PROXY: `http://${via}`,
  }), /proxy connection failed/);
});

test("download checks an HTTPS proxy's certificate against the proxy's own name", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmcp-tlsproxy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pair = (name, san) => {
    const key = path.join(dir, `${name}.key`);
    const cert = path.join(dir, `${name}.pem`);
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", `/CN=${name}`, "-addext", `subjectAltName=${san}`, "-keyout", key, "-out", cert,
    ], { stdio: "ignore" });
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  };
  // The destination is only reached through the tunnel, so its name never resolves.
  const destination = "downloads.fixture.test";
  const originTLS = pair("origin", `DNS:${destination}`);
  const proxyTLS = pair("proxy", "DNS:localhost");
  const ca = path.join(dir, "ca.pem");
  fs.writeFileSync(ca, Buffer.concat([originTLS.cert, proxyTLS.cert]));

  const origin = https.createServer(originTLS, (req, res) => res.end("archive"));
  const proxy = https.createServer(proxyTLS);
  const connects = [];
  proxy.on("connect", (req, socket) => {
    connects.push(req.url);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    origin.emit("connection", socket);
  });
  await new Promise((resolve, reject) => proxy.once("error", reject).listen(0, "localhost", resolve));
  t.after(() => proxy.close());

  const dest = path.join(dir, "archive");
  await downloadWithEnv(`https://${destination}/archive`, dest, {
    HTTPS_PROXY: `https://localhost:${proxy.address().port}`, NODE_EXTRA_CA_CERTS: ca,
  });
  assert.deepStrictEqual(connects, [`${destination}:443`]);
  assert.strictEqual(fs.readFileSync(dest, "utf8"), "archive");
});
