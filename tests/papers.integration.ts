import { test } from "node:test";
import assert from "node:assert/strict";
import { readSource } from "../lib/source-reader";

/**
 * Real papers over the internet (through the network guard, and Brave for pages that need JavaScript): run with
 * npx tsx --test tests/papers.integration.ts. No Copilot requests. Publishers change their pages, so a failure here may be theirs.
 */
const read = (input: string) => readSource(input, {});
test("arXiv: the abstract page leads to the full PDF", { timeout: 120_000 }, async () => {
  const paper = await read("https://arxiv.org/abs/1706.03762");
  assert.equal(paper.kind, "pdf"); assert.equal(paper.title, "Attention Is All You Need");
  assert.ok(paper.text.length > 30_000); assert.match(paper.text, /Scaled Dot-Product Attention/);
});
test("PubMed Central: the article's full text through Europe PMC or NCBI's API", { timeout: 120_000 }, async () => {
  const paper = await read("https://pmc.ncbi.nlm.nih.gov/articles/PMC7095418/");
  assert.equal(paper.kind, "fulltext"); assert.match(paper.title, /pneumonia outbreak associated with a new coronavirus/i);
  assert.ok(paper.text.length > 20_000);
});
test("a DOI with an open-access copy is read in full (PLOS ONE via OpenAlex)", { timeout: 120_000 }, async () => {
  const paper = await read("10.1371/journal.pone.0008694");
  assert.equal(paper.kind, "pdf"); assert.match(paper.notes[0], /Open-access copy found through OpenAlex/);
  assert.match(paper.text, /Mapping Change in Large Networks/);
});
test("a publisher page built with JavaScript is rendered; with only its abstract public, it's reported as such (IEEE Xplore)", { timeout: 180_000 }, async () => {
  const paper = await read("https://doi.org/10.1109/tii.2018.2873186");
  assert.equal(paper.kind, "rendered"); assert.match(paper.title, /Digital Twin in Industry/);
  assert.match(paper.text, /Digital twin \(DT\) is one of the most promising/);
  assert.equal(paper.paywalled, true); assert.match(paper.notes[0], /full text appears to need a subscription or sign-in/);
});
test("a paywalled paper with no open-access copy is reported, with its public abstract (Nature)", { timeout: 120_000 }, async () => {
  const paper = await read("https://doi.org/10.1038/s41586-019-1724-z");
  assert.equal(paper.paywalled, true);
  assert.match(paper.notes[0], /behind a paywall or sign-in, and no legal open-access copy[\s\S]*Don't try to get around it/);
  assert.match(paper.text, /StarCraft/);
});
test("a check that the visitor is a person is refused, not got around (OpenReview)", { timeout: 120_000 }, async () => {
  await assert.rejects(read("https://openreview.net/forum?id=YicbFdNTTy"), /check that the visitor is a person[\s\S]*doesn't get around/);
});
