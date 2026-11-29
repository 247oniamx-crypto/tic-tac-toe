import test from "node:test";
import assert from "node:assert/strict";
import { createBoard, getWinningLine, getGameOutcome, nextTurn } from "../game.js";

test("board size is player count plus one", () => {
  for (let players = 2; players <= 6; players++) {
    const board = createBoard(players);
    assert.equal(board.size, players + 1);
    assert.equal(board.cells.length, (players + 1) ** 2);
  }
});
test("rejects unsupported player counts", () => {
  assert.throws(() => createBoard(1), RangeError);
  assert.throws(() => createBoard(7), RangeError);
});
test("detects rows, columns and both diagonals", () => {
  assert.deepEqual(getWinningLine(["X","X","X",null,null,null,null,null,null],3,"X"),[0,1,2]);
  assert.deepEqual(getWinningLine(["O",null,null,"O",null,null,"O",null,null],3,"O"),[0,3,6]);
  assert.deepEqual(getWinningLine(["△",null,null,null,"△",null,null,null,"△"],3,"△"),[0,4,8]);
  assert.deepEqual(getWinningLine([null,null,"X",null,"X",null,"X",null,null],3,"X"),[2,4,6]);
});
test("draw requires a full board without a winner", () => {
  assert.equal(getGameOutcome(["X","O","X","X","O","O","O","X","X"],3,"X").draw,true);
});
test("turn advances and wraps", () => {
  assert.equal(nextTurn(0,3),1);
  assert.equal(nextTurn(2,3),0);
});
