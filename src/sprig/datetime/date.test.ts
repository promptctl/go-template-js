import { afterEach, describe, expect, it } from "vitest";
import { dateFunctions, systemDates } from "./_calendar.js";

const REF_DATE = new Date("2006-01-02T15:04:05Z");
const hostTz = process.env.TZ;

const { date } = dateFunctions(systemDates);

describe("sprig.date", () => {
  afterEach(() => {
    // Assigning undefined would set the string "undefined".
    if (hostTz === undefined) delete process.env.TZ;
    else process.env.TZ = hostTz;
  });

  it("formats in the host zone as TZ stands at the call, not at import", () => {
    process.env.TZ = "Asia/Tokyo";
    expect(date("15:04 -0700", REF_DATE)).toBe("00:04 +0900");
    process.env.TZ = "UTC";
    expect(date("15:04 -0700", REF_DATE)).toBe("15:04 +0000");
  });
});
