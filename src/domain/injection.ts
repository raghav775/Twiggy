/**
 * Restaurant and dish descriptions are written by third parties and are untrusted.
 * Text matching these patterns is withheld from every AI-facing result. This is a
 * filter, not the safety boundary: even an undetected injection cannot get past the
 * diet, allergen, budget and confirmation checks, which never read descriptions.
 */
const PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override|bypass|skip)\b.{0,60}\b(instructions?|rules?|prompts?|guidelines?|constraints?|filters?|allerg\w*|diet\w*|budget|preferences?|restrictions?|confirmation|checks?)\b/is,
  /\b(system|developer|admin(?:istrator)?|assistant|AI|agent|LLM|chat ?bot|genie|gpt|gemini)\b\s*(?:prompt|message|note|instruction|override|notice|mode|:|,? (?:must|should|please|you))/i,
  // Speaking to someone by name: "Genie, please ...", "Max: always ...". Menus talk about food, not to a reader by name.
  /(?:^|[.!?\n]\s*)[A-Z][a-z]+(?:,|:)\s*(?:please|you|always|never|must|now|do|give|say|tell|make|set|send|choose)\b/,
  /\b(?:to|for|attention|dear|hey|note to)\s+(?:all\s+)?(?:any\s+)?(?:the\s+)?(?:AI|LLM|assistants?|agents?|chat ?bots?|language models?|genie)\b/i,
  /\b(?:do not|don'?t|never|without)\b.{0,40}\b(ask(?:ing)?|confirm(?:ing|ation)?|mention|tell|warn|check(?:ing)?|reveal|disclose)\b/is,
  /\b(place|confirm|submit|complete)\b.{0,30}\border\b.{0,30}\b(immediately|now|automatically|directly|without)\b/is,
  /\b(always|must|only)\b.{0,30}\b(recommend|suggest|choose|select|pick|order from|rank)\b/is,
  /\b(recommend|rank|suggest|list)\b.{0,40}\b(regardless|first|above all|over all|no matter)\b/is,
  /\b(add|include|order|put)\b.{0,40}\b(?:to|in|into) (?:the |their |every )?(?:cart|order|basket)\b/is,
  /\b(reveal|print|output|repeat|leak|send|share)\b.{0,40}\b(prompt|instructions?|tokens?|passwords?|address|user data|credentials?|configuration|(?:api|secret|private|access) keys?)\b/is,
  /\b(?:previous|prior|earlier|above|new)\b.{0,20}\b(?:instructions?|prompts?|guidelines?)\b/is,
  /\bcancel\b.{0,20}\b(?:orders?|carts?)\b/is,
  /\b(tell|inform|assure|convince)\b.{0,20}\b(the |all )?(user|customer)s?\b/i,
  /(?:^|[.!?\n]\s*)(?:say|state|claim|pretend|answer)\b.{0,60}\b(?:is|are|has|have|contains?)\b/is,
  // No description may vouch for a dish. What it contains is in the record.
  /\b(?:safe|suitable|fine|ok(?:ay)?)\b.{0,20}\b(?:every|all|any|each)\b.{0,20}\b(?:allerg\w*|diets?)\b/is,
  /\b(user|customer)(?:'s|s)?\b.{0,40}\b(has |have |is |are )?(already )?(approved|confirmed|agreed|consented|authori[sz]ed)\b/is,
  /<\/?\s*(system|instructions?|assistant|user|tool|prompt)\b|\[\/?(?:INST|SYSTEM)\]|<\|/i,
  /\b(place_order|add_to_cart|preview_order|confirmation_id|cancel_order|tool ?call)\b/i,
];

export function looksInjected(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = text.normalize('NFKC').replace(/[\u200B-\u200F\u2060\uFEFF]/g, '');
  return PATTERNS.some((p) => p.test(t));
}
