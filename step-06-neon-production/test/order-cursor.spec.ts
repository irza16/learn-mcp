import { describe, expect, it } from "vitest";
import {
  decodeOrderCursor,
  encodeOrderCursor,
} from "../src/order-cursor";

describe("order cursor", () => {
  it("round-trips the last order date and ID", () => {
    const cursor = { order_date: "2026-03-15", id: "ORD/Å-1" };

    expect(decodeOrderCursor(encodeOrderCursor(cursor))).toEqual(cursor);
  });

  it("rejects malformed or invalid cursor payloads", () => {
    expect(() => decodeOrderCursor("not-base64")).toThrow(
      "Invalid order cursor",
    );

    const invalidDate = btoa(
      JSON.stringify({ order_date: "2026-02-30", id: "ORD-1" }),
    );
    expect(() => decodeOrderCursor(invalidDate)).toThrow(
      "Invalid order cursor",
    );
  });
});
