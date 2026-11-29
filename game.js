export const MARKS = ["X", "O", "△", "□", "◇", "☆"];
export function createBoard(playerCount) {
  if (!Number.isInteger(playerCount) || playerCount < 2 || playerCount > 6) throw new RangeError("Player count must be between 2 and 6");
  const size = playerCount + 1;
  return { size, cells: Array(size * size).fill(null) };
}
export function getWinningLine(board, size, mark) {
  if (!Array.isArray(board) || board.length !== size * size || !mark) return null;
  const lines = [];
  for (let row = 0; row < size; row++) lines.push(Array.from({ length: size }, (_, col) => row * size + col));
  for (let col = 0; col < size; col++) lines.push(Array.from({ length: size }, (_, row) => row * size + col));
  lines.push(Array.from({ length: size }, (_, i) => i * size + i));
  lines.push(Array.from({ length: size }, (_, i) => i * size + (size - 1 - i)));
  return lines.find(line => line.every(index => board[index] === mark)) || null;
}
export function getGameOutcome(board, size, mark) {
  const winningLine = getWinningLine(board, size, mark);
  return { winner: winningLine ? mark : null, winningLine, draw: !winningLine && board.every(Boolean) };
}
export function nextTurn(currentIndex, playerCount) {
  return (currentIndex + 1) % playerCount;
}
