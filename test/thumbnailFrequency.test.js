import assert from "node:assert/strict";
import test from "node:test";
import { THUMBNAIL_POLICY, mayRefresh } from "../src/thumbnails/policy.js";

test("las capturas esperan 90 segundos y conservan los límites económicos", () => {
    assert.equal(THUMBNAIL_POLICY.minRefreshIntervalMs, 90_000);
    assert.equal(mayRefresh(100_000, 189_999), false);
    assert.equal(mayRefresh(100_000, 190_000), true);
    assert.equal(THUMBNAIL_POLICY.maxTargetsPerRefresh, 10);
    assert.equal(THUMBNAIL_POLICY.maxR2ClassAOperationsPerMonth, 30_000);
    assert.equal(THUMBNAIL_POLICY.maxR2ClassBOperationsPerMonth, 60_000);
});
