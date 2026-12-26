/**
 * Finds a delivery address in a message and separates it from the rest, so that "5 Linking Road" is
 * never read as five portions, or "12 Jain Temple Road" as a diet. The rest is parsed on its own.
 */
export interface Destination {
  /** The address, or null when only a place was named, such as "my office". */
  line: string | null;
  /** A place that was named without saying where it is. */
  place: string | null;
  rest: string;
}

const STREET =
  '(?:road|rd|street(?! (?:food|style))|lane|nagar|layout|colony|sector|marg|chowk|avenue|enclave|vihar|apartments?|society|towers?|extension|circle|khas)\\b';
const HOUSE = '(?:(?:flat|house|plot|door|shop|room|no|#)[ .#-]*)*[a-z]?-?\\d+[\\w/-]*,?';
/** "4B, 12 MG Road" and "flat 7, 12 MG Road". A bare number in front could be a quantity. */
const FLAT =
  '(?:(?:flat|house|plot|door|shop|room|apartment|apt)[ .#-]*(?:no[ .#-]*)?[a-z]?-?\\d+[\\w/-]*|[a-z]-?\\d+|\\d+[a-z])';
/** A number followed by one of these counts something, so it does not start an address. */
const UNIT =
  "(?:people|persons?|guests?|friends?|of|rs|rupees|mins?|minutes|hours?|am|pm|o'?clock|baje|or|and|for|max|total|portions?|plates?|pieces?|stars?|more|less|each|x)\\b";
/** "22 Church Street", but not "3 rolls from Food Street". */
const NUMBERED_STREET = `(?:${FLAT},? )?${HOUSE}(?: (?!(?:from|with|in|to|at|\\d+)\\b|${UNIT})[\\p{L}'.]+,?){1,4}? ${STREET}`;
const STREETLIKE = new RegExp(
  `^(?:${HOUSE} (?!${UNIT})\\p{L}{2,}|(?:[\\p{L}\\p{N}'.#-]+,? ){1,6}?${STREET})`,
  'iu',
);

/** Where an address stops and the user says something else. */
const END = new RegExp(
  [
    // Words that never belong to an address, whatever comes before them.
    "[\\s,;.!?]+(?:(?:and|also|then) )*(?=(?:but|with|without|bina|allergic|i'?m|i am|i have|i want|i need|we|don'?t|do not|instead|please|pls|thanks|thank you|asap|now|pe|par|mein|ko|karo|kar do|bhej\\w*)\\b)",
    '[\\s,;.!?]+(?=no (?!\\d|[a-z]?-?\\d|[a-z]\\b))',
    '[\\s,;.!?]+(?=for (?:\\d|(?:me|my|the|us|two|three|four|five|six)\\b))',
    '[\\s,;.!?]+(?=(?:under|below|within|less than|max(?:imum)?|up ?to) (?:₹|rs\\.? ?)?\\d)',
    '[\\s,;.!?]+(?=in (?:₹|\\d+ ?(?:min|h)|(?:an?|half)\\b))',
    '[\\s,;.!?]+(?=(?:at|by|around|before|after) \\d)',
    // Words that only start something new after a break.
    `(?:\\s*[,;.!?]\\s*(?:(?:and|also|then) )*|\\s+and (?:also |then )?)(?=(?:make|add|order|keep|also|get|give|bring|cancel|remove|swap|replace|change|show|suggest|find|want|need|avoid|skip|not|veg(?:etarian)?|vegan|non-?veg|jain (?:food|please|only)|spicy|something|anything|nothing|it|is|are|can|could|will|my (?!home)|he|she|they|this|that)\\b|\\p{L}+ (?:allergy|intoleran))`,
    '\\s+and (?=\\d|(?:an?|some|one|two|three|four|five|six)\\b)',
  ].join('|'),
  'iu',
);

/** The user's usual address, or nobody's address in particular. */
const NOWHERE_NEW =
  /^(?:me|us|here|my|everyone|all|both|each|(?:my |the |our )?(?:same|usual|default|saved)\b.*|(?:my |the |our )?(?:home|house|place|door|doorstep|gate|lobby|reception|location)|.*\baddress)$|^(?:me|us) /i;
const NAMED_PLACE =
  /^(?:my |the |our |a |his |her |their )?(?:office|work(?:place)?|hotel|hostel|college|school|hospital|gym|shop|friends?|brother|sister|mom|mum|mother|dad|father|parents?|wife|husband|colleagues?|boss|neighbou?r|aunt|uncle|cousin|partner|boyfriend|girlfriend|him|her|them|someone|somebody)\b/i;
/** "my office at 5 MG Road": what matters comes after the "at". */
const PLACE_AT = /^(?:me|us|here|(?:my |the |our )?[\p{L}']+(?: [\p{L}']+)?)(?:,? at|:) /iu;

const ADDRESS_WORD =
  /(?:\b(?:change|update|set|switch|use|make) )?(?:\b(?:my|the|a|this|new|different|another|correct|delivery|drop) )*\b(?:address|location)\b(?: for this order| now)?(?: to\b| is\b|\s*[:=])(?!\s*(?:on|in|wrong|not|incorrect|correct|right|set|saved|old|different|same|being|for|used|it|this|that)\b)\s*/iu;
const SEND_IT_TO =
  /\b(?:deliver(?:y|ed|ing)?|send|ship|bring|drop)(?: (?:it|this|that|them|these|everything|the (?:order|food)|my (?:order|food)))?(?: off)? to /iu;
/** With the food named in between, or with "at", it has to look like a street address. */
const SEND_FOOD_TO =
  /(?<=\b(?:deliver(?:y|ed|ing)?|send|ship|bring|drop)\b(?: [\p{L}\p{N}',&-]+){0,8}?) (?:to|at) /iu;
const BARE = new RegExp(`(?:^|[,;.!?] *|\\b(?:to|at) )(?=${NUMBERED_STREET})`, 'iu');

/** "Option 1" answers another question than the one about the address. */
const JUST_A_PICK =
  /^(?:the )?(?:(?:option|choice|number|item|dish|no\.?|#) ?)?\d{1,2}(?:st|nd|rd|th)?(?: (?:one|please|pls))*[.!]?$/i;

const tidy = (s: string) => s.normalize('NFKC').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();

export function findDestination(text: string, expected = false): Destination | null {
  const t = tidy(text);
  const read = (start: number) => {
    const place = PLACE_AT.exec(t.slice(start))?.[0].length ?? 0;
    const from = STREETLIKE.test(t.slice(start + place)) ? start + place : start;
    const end = from + (END.exec(t.slice(from))?.index ?? t.length);
    const line = t.slice(from, end).replace(/[\s,.;!?]+$/, '');
    return { line, end };
  };
  for (const [lead, strict] of [
    [ADDRESS_WORD, false],
    [SEND_IT_TO, false],
    [SEND_FOOD_TO, true],
    [BARE, true],
  ] as const) {
    const m = lead.exec(t);
    if (!m) continue;
    const found = read(m.index + m[0].length);
    const { line } = found;
    const street = STREETLIKE.test(line);
    const rest = `${t.slice(0, m.index)} ; ${t.slice(found.end)}`;
    if (!street && NAMED_PLACE.test(line)) return { line: null, place: line, rest };
    // A number that is not a house number is a time, an amount or a head count.
    if (street || (!strict && line.length > 2 && !/^\d/.test(line) && !NOWHERE_NEW.test(line)))
      return { line: line.slice(0, 200), place: null, rest };
  }
  // Genie has just asked for the address, so the reply is one if it could be.
  if (
    expected &&
    !JUST_A_PICK.test(t) &&
    /\d|road|street|nagar|colony|block|sector|floor|apartment|layout|lane|park|marg/i.test(t)
  ) {
    const found = read(0);
    if (found.line.length > 2)
      return { line: found.line.slice(0, 200), place: null, rest: t.slice(found.end) };
  }
  return null;
}
