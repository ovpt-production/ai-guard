import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBytesShort } from "../src/human-display.ts";

for (const locale of ["fr", "en"]) {
  const format = (bytes) => formatBytesShort(bytes, locale);
  const french = locale === "fr";
  test("short sizes " + locale + " · first binary megabyte and its neighbours", () => {
    const actual = [1048576, 1048577, 1572864, 3145728].map(format);
    assert.deepEqual(actual, french
      ? ["1,0 Mio", "1,0 Mio", "1,5 Mio", "3,0 Mio"]
      : ["1.0 MiB", "1.0 MiB", "1.5 MiB", "3.0 MiB"],
      "the first MiB starts at 1048576 bytes");

    // Quantisation may display 1024.0 KiB just below one MiB.
    const probes = [1048474, 1048524, 1048525, 1048574, 1048575];
    for (const n of probes) {
      const match = (french ? /^(\d+),(\d) Kio$/ : /^(\d+)\.(\d) KiB$/).exec(format(n));
      assert.ok(match, "the last kilobytes still have one decimal place");
      const tenths = Number(match[1] + match[2]);
      assert.ok(Math.abs(tenths * 1024 - n * 10) <= 512, "within half a displayed step");
    }
  });

  test("short sizes " + locale + " · exact half steps and their adjacent bytes", () => {
    // 1280 bytes and 1310720 bytes are exactly 1.25 of the displayed unit.
    const actual = [1279, 1280, 1281, 1310719, 1310720, 1310721].map(format);
    assert.deepEqual(actual, french
      ? ["1,2 Kio", "1,3 Kio", "1,3 Kio", "1,2 Mio", "1,3 Mio", "1,3 Mio"]
      : ["1.2 KiB", "1.3 KiB", "1.3 KiB", "1.2 MiB", "1.3 MiB", "1.3 MiB"],
      "round an exact half step upward in each unit");
  });
}
