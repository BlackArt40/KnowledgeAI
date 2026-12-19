import { describe, expect, it } from "vitest";
import { readCookie, readRequestCookie } from "./cookies";

describe("readCookie", () => {
  it("finds a cookie among others and trims whitespace", () => {
    const header = "a=1;  kai-token=abc.def.ghi ; kai-workspace=ws_1";
    expect(readCookie(header, "kai-token")).toBe("abc.def.ghi");
    expect(readCookie(header, "kai-workspace")).toBe("ws_1");
    expect(readCookie(header, "a")).toBe("1");
  });

  it("keeps '=' inside the value (only the first '=' splits)", () => {
    expect(readCookie("kai-token=abc=def==; other=1", "kai-token")).toBe("abc=def==");
  });

  it("does not match names that only share a prefix", () => {
    const header = "kai-token-extra=nope; my-kai-token=nope2";
    expect(readCookie(header, "kai-token")).toBeNull();
  });

  it("returns null for missing, empty, or absent headers", () => {
    expect(readCookie(null, "kai-token")).toBeNull();
    expect(readCookie(undefined, "kai-token")).toBeNull();
    expect(readCookie("", "kai-token")).toBeNull();
    expect(readCookie("kai-token=", "kai-token")).toBeNull();
    expect(readCookie("kai-token=   ", "kai-token")).toBeNull();
    expect(readCookie("other=1", "kai-token")).toBeNull();
  });

  it("takes the first match when a cookie name repeats", () => {
    expect(readCookie("kai-token=first; kai-token=second", "kai-token")).toBe("first");
  });

  it("reads from a Request", () => {
    const req = new Request("http://localhost/api/auth/me", {
      headers: { cookie: "kai-token=t1; kai-workspace=ws_2" },
    });
    expect(readRequestCookie(req, "kai-token")).toBe("t1");
    expect(readRequestCookie(req, "kai-workspace")).toBe("ws_2");
    expect(readRequestCookie(req, "missing")).toBeNull();
  });
});
