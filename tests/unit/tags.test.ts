import { describe, expect, it } from "bun:test";
import {
  hasCacheTag,
  mergeCacheTagMaps,
  normalizeCacheTagMap,
  parseCacheTagsHeader,
} from "../../src/lib/cache/tags.ts";

describe("cache tag helpers", () => {
  it("normalizes string and array values into group -> string[]", () => {
    expect(normalizeCacheTagMap({
      "wiki:title": "Index",
      "wiki:category": ["Characters", "World", "Characters", ""],
      invalid: 123,
      "": "ignored",
    })).toEqual({
      "wiki:title": ["Index"],
      "wiki:category": ["Characters", "World"],
    });
  });

  it("merges tag maps as union per group", () => {
    expect(mergeCacheTagMaps(
      { "wiki:title": "Index", "wiki:category": ["Characters"] },
      { "wiki:title": ["Other"], "wiki:category": ["World", "Characters"] },
    )).toEqual({
      "wiki:title": ["Index", "Other"],
      "wiki:category": ["Characters", "World"],
    });
  });

  it("parses JSON response headers and rejects invalid shapes", () => {
    expect(parseCacheTagsHeader('{"wiki:title":"Index","wiki:category":["A","B"]}')).toEqual({
      "wiki:title": ["Index"],
      "wiki:category": ["A", "B"],
    });
    expect(() => parseCacheTagsHeader("[]")).toThrow("JSON object");
    expect(() => parseCacheTagsHeader('{"x": 1}')).toThrow("invalid cache tag value");
    expect(parseCacheTagsHeader('{"x":"a","y":"b"}')).toEqual({ x: ["a"], y: ["b"] });
    expect(() => parseCacheTagsHeader("not-json")).toThrow("valid JSON");
    expect(() => parseCacheTagsHeader('{"x":""}')).toThrow("invalid cache tag value");
  });

  it("checks group/value membership", () => {
    const tags = { "wiki:title": ["Index"], "wiki:category": ["A", "B"] };
    expect(hasCacheTag(tags, "wiki:title", "Index")).toBe(true);
    expect(hasCacheTag(tags, "wiki:title", "Other")).toBe(false);
    expect(hasCacheTag(tags, "wiki:category", "B")).toBe(true);
  });
});
