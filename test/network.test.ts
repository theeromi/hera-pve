import { describe, expect, test } from "vitest";
import { openDatabase } from "../src/db/database.ts";
import { buildApp } from "../src/server/app.ts";
import { LoginLimiter, userCount } from "../src/server/auth.ts";
import { hostAllowed, trustProxySetting } from "../src/server/network.ts";

const CODE = "AAAA-BBBB-CCCC";
const PASSWORD = "a long enough password";
const app = (options: Partial<Parameters<typeof buildApp>[0]> = {}) =>
  buildApp({ db: openDatabase(":memory:"), connections: () => [], setupCode: CODE, dataDir: "/data", ...options });
const post = (a: ReturnType<typeof app>, url: string, payload: object, headers: Record<string, string> = {}) =>
  a.inject({ method: "POST", url, payload, headers: { "x-hera": "1", ...headers } });

describe("DNS rebinding", () => {
  test("answers to addresses and LAN names, not to a public name pointed at it", () => {
    for (const host of ["192.168.1.50:8080", "[fd00::5]:8080", "localhost:8080", "hera:8080", "hera.local", "hera.lan:8080", "hera.home.arpa", "hera.local."]) {
      expect(hostAllowed(host), host).toBe(true);
    }
    for (const host of ["evil.example", "rebind.attacker.com:8080", "192.168.1.50.nip.io"]) expect(hostAllowed(host), host).toBe(false);
    expect(hostAllowed("hera.example.com", ["hera.example.com"])).toBe(true);
    expect(hostAllowed("a.lab.example.com", ["*.lab.example.com"])).toBe(true);
  });

  test("a request under a public name is refused before anything runs", async () => {
    const a = app();
    const res = await a.inject({ url: "/api/session", headers: { host: "rebind.attacker.com" } });
    expect(res.statusCode).toBe(421);
    expect(res.body).toMatch(/HERA_HOSTNAMES/);
    expect((await a.inject({ url: "/api/session", headers: { host: "192.168.1.50:8080" } })).statusCode).toBe(200);
  });
});

describe("guessing passwords", () => {
  test("parallel guesses can't get past the limit while the first is still being checked", async () => {
    const a = app();
    await post(a, "/api/setup", { code: CODE, username: "admin", password: PASSWORD });
    const results = await Promise.all(Array.from({ length: 30 }, () => post(a, "/api/login", { username: "admin", password: "wrong" })));
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 401)).toHaveLength(10);
    expect(codes.filter((c) => c === 429)).toHaveLength(20);
  });

  test("behind one proxy, a client can't pick its own address with X-Forwarded-For", async () => {
    const a = app({ trustProxy: trustProxySetting("1") });
    await post(a, "/api/setup", { code: CODE, username: "admin", password: PASSWORD });
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      // The proxy appends the real client (198.51.100.7); the client wrote the rest.
      const res = await post(a, "/api/login", { username: "admin", password: "wrong" }, { "x-forwarded-for": `10.0.0.${i}, 198.51.100.7` });
      codes.push(res.statusCode);
    }
    expect(codes.slice(10)).toEqual([429, 429]);
  });

  test("the limiter forgets addresses once their attempts expire, and caps how many it keeps", () => {
    const limiter = new LoginLimiter(10, 1000);
    limiter.attempt("a", 0);
    expect(limiter.size).toBe(1);
    limiter.attempt("b", 5000); // "a" expired
    expect(limiter.attempt("a", 5000)).toBe(0);
    for (let i = 0; i < LoginLimiter.MAX_KEYS + 50; i++) limiter.attempt(`ip${i}`, 6000);
    expect(limiter.size).toBe(LoginLimiter.MAX_KEYS);
  });
});

describe("first-run setup", () => {
  test("two setups at once create one account", async () => {
    const db = openDatabase(":memory:");
    const a = app({ db });
    const [one, two] = await Promise.all([
      post(a, "/api/setup", { code: CODE, username: "admin", password: PASSWORD }),
      post(a, "/api/setup", { code: CODE, username: "evil", password: PASSWORD }),
    ]);
    expect([one.statusCode, two.statusCode].sort()).toEqual([200, 409]);
    expect(userCount(db)).toBe(1);
  });

  test("a too-short password doesn't use up the setup code", async () => {
    const a = app();
    expect((await post(a, "/api/setup", { code: CODE, username: "admin", password: "short" })).statusCode).toBe(400);
    expect((await post(a, "/api/setup", { code: CODE, username: "admin", password: PASSWORD })).statusCode).toBe(200);
  });
});
