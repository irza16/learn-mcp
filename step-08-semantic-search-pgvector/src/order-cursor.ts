export type OrderCursor = {
  order_date: string;
  id: string;
};

function isOrderDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
}

export function encodeOrderCursor(cursor: OrderCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function decodeOrderCursor(value: string): OrderCursor {
  try {
    const binary = atob(value);
    if (btoa(binary) !== value) throw new Error();

    const bytes = Uint8Array.from(binary, (character) =>
      character.charCodeAt(0)
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("order_date" in parsed) ||
      !("id" in parsed) ||
      !isOrderDate(parsed.order_date) ||
      typeof parsed.id !== "string" ||
      parsed.id.length === 0
    ) {
      throw new Error();
    }

    return { order_date: parsed.order_date, id: parsed.id };
  } catch {
    throw new Error("Invalid order cursor. Start again without a cursor.");
  }
}
