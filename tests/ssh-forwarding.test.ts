import { expect, test } from "nsh/test";
import { parsePort } from "../src/settings/ForwardSection";

test("loopback forwarding accepts decimal ports only and reserves blank local input for allocation", () => {
  for (const text of ["-1", "0", "+2", "0x50", "1e3", "65536", "999999", "80/udp", "3:80", "1.5", "  ", "80\n-L 1", "１２"]) {
    expect(parsePort(text)).toBe(null);
  }
  expect(parsePort(" 1 ")).toBe(1);
  expect(parsePort("65535")).toBe(65535);
  expect(parsePort("", true)).toBe(0);
  expect(parsePort("0", true)).toBe(null);
  expect(parsePort("1023", true)).toBe(null);
  expect(parsePort("1024", true)).toBe(1024);
  expect(parsePort("3000", true)).toBe(3000);
});
