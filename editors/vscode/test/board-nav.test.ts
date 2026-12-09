import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptRender, chooseBoard, emptyBoardNav, goBack, navAfterTreeFailure, settleBoard, type BoardNavNode } from "../src/board-nav.ts";

const tree: BoardNavNode = {
  target: "",
  children: [
    { target: "layers.night", children: [{ target: "layers.night.scenarios.late" }] },
    { target: "layers.day" },
  ],
};

test("an unknown board target falls back to the root and is not kept", () => {
  const selected = chooseBoard(emptyBoardNav(), tree, "layers.night; rm -rf /");
  assert.deepEqual(selected, { target: "", history: [] });
  const nested = chooseBoard({ target: "layers.day", history: [""] }, tree, "layers.nope");
  assert.equal(nested.target, "");
  assert.deepEqual(nested.history, ["", "layers.day"]);
});

test("choosing a board records history, and back walks it", () => {
  const night = chooseBoard(emptyBoardNav(), tree, "layers.night");
  assert.deepEqual(night, { target: "layers.night", history: [""] });
  const late = chooseBoard(night, tree, "layers.night.scenarios.late");
  assert.deepEqual(late, { target: "layers.night.scenarios.late", history: ["", "layers.night"] });
  const back = goBack(late, tree);
  assert.deepEqual(back, { target: "layers.night", history: [""] });
  assert.deepEqual(goBack(back, tree), { target: "", history: [] });
  assert.deepEqual(goBack(emptyBoardNav(), tree), emptyBoardNav());
});

test("an unreadable board tree returns to the root instead of keeping the previous target", () => {
  const failed = navAfterTreeFailure({ target: "layers.night", history: ["", "layers.day"] });
  assert.deepEqual(failed, { target: "", history: [""] });
  assert.deepEqual(navAfterTreeFailure(emptyBoardNav()), emptyBoardNav());
});

test("a board that disappeared falls back to the root without dropping a valid history", () => {
  const state = { target: "layers.gone", history: ["", "layers.day", "layers.gone"] };
  const settled = settleBoard(state, tree);
  assert.equal(settled.target, "");
  assert.deepEqual(settled.history, ["", "layers.day"]);
  const kept = settleBoard({ target: "layers.day", history: [""] }, tree);
  assert.deepEqual(kept, { target: "layers.day", history: [""] });
});

test("a render for an older target is rejected once the selection moves", () => {
  assert.equal(acceptRender(1, 1, "layers.night", "layers.night"), true);
  assert.equal(acceptRender(1, 2, "layers.night", "layers.day"), false);
  assert.equal(acceptRender(2, 2, "layers.night", "layers.day"), false);
});
