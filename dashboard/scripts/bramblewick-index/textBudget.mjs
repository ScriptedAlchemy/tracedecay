// How much source text the rooms of one file may keep. Nested expressions repeat
// their source at every level, so one body can pass the limit on its own. A room
// that does not fit is emptied and gives its text back, leaving room for the
// bodies after it. plugin/t3/tla/textBudget.tla.ts checks syntaxInteriors() in
// syntaxFlow.mjs with these rules.
export const maxTextBytes = 5 * 1024 * 1024;

/**
 * Whether a file's rooms still fit after spending text.
 * @param {number} total
 * @param {number} limit
 */
export const withinText = (total, limit) => total <= limit;

/**
 * The text a file keeps once a room is drawn or emptied.
 * @param {number} total
 * @param {number} before the total when the room began
 * @param {boolean} drawn
 */
export const textAfterRoom = (total, before, drawn) => (drawn ? total : before);
