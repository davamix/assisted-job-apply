// The notice LinkedIn shows in the job header when a posting takes no applications. It has more
// than one wording ("No longer accepting applications", "Not currently accepting applications"),
// so the scripts share this one pattern. Test it against the header only, the text before the
// description: a description can say "not currently accepting applications from agencies".
// The Spanish form of the second wording is unconfirmed, so any lead-in is accepted.
const CLOSED_RE = /(?:no longer|not currently) accepting applications|no se aceptan solicitudes/i;

module.exports = { CLOSED_RE };
