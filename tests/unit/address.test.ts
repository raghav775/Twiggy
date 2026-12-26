import { describe, expect, it } from 'vitest';
import { parse } from '../../src/agent/nlu.js';

/** The number, street name or shop number in a message must never become portions, a diet or a budget. */
describe('addresses inside a request', () => {
  it.each([
    [
      'order chole masala and deliver it to 5 Linking Road',
      { address: '5 Linking Road', quantity: null, terms: ['chole', 'masala'] },
    ],
    [
      'chicken biryani, deliver to 22 Church Street',
      { address: '22 Church Street', quantity: null, terms: ['chicken', 'biryani'] },
    ],
    [
      'order chicken biryani to 22 Church Street',
      { address: '22 Church Street', quantity: null, terms: ['chicken', 'biryani'] },
    ],
    [
      'chicken biryani, 22 Church Street',
      { address: '22 Church Street', quantity: null, terms: ['chicken', 'biryani'] },
    ],
    [
      'deliver paneer tikka to 14 Hauz Khas under 300',
      {
        address: '14 Hauz Khas',
        quantity: null,
        terms: ['paneer', 'tikka'],
        limits: { maxPrice: 300 },
      },
    ],
    [
      'deliver to 5 Linking Road in 30 minutes',
      { address: '5 Linking Road', quantity: null, limits: { maxEta: 30 } },
    ],
    [
      'deliver 3 masala dosas to 9 Park Lane',
      { address: '9 Park Lane', quantity: 3, terms: ['masala', 'dosas'] },
    ],
    [
      'my address is 40 Residency Road, order two masala dosas',
      { address: '40 Residency Road', quantity: 2, terms: ['masala', 'dosas'] },
    ],
    [
      'change the address to 12 Peanut Street and make it two',
      { action: 'set_quantity', address: '12 Peanut Street', quantity: 2, limits: {} },
    ],
    ['deliver to 12 Jain Temple Road', { action: 'address', address: '12 Jain Temple Road' }],
    [
      'send it to Flat No 12, Rose Apartments, Indiranagar please',
      { action: 'address', address: 'Flat No 12, Rose Apartments, Indiranagar' },
    ],
    ['deliver to me at 5 Linking Road', { action: 'address', address: '5 Linking Road' }],
    ['deliver to my office at 5 MG Road', { action: 'address', address: '5 MG Road' }],
    ['22 Church Street pe bhej do', { address: '22 Church Street', quantity: null }],
    ['actually deliver to Whitefield', { action: 'address', address: 'Whitefield' }],
  ])('%s', (text, want) => expect(parse(text)).toMatchObject(want));

  it('reads a diet, price or portion out of an address never', () => {
    for (const t of ['deliver to 12 Jain Temple Road', 'deliver to 22 Church Street'])
      expect(parse(t)).toMatchObject({ limits: {}, avoid: [], quantity: null });
  });

  it.each([
    ['deliver to 5 Linking Road, no peanuts please', { allergens: ['peanut'] }],
    ['deliver to 5 Linking Road. I am allergic to peanuts', { allergens: ['peanut'] }],
    ['deliver to 5 Linking Road no peanuts', { allergens: ['peanut'] }],
    ['deliver to 5 Linking Road, peanut allergy', { allergens: ['peanut'] }],
    ['deliver to 5 Linking Road and I am vegetarian', { diet: 'veg' }],
    ['I am allergic to dairy, send it to 9 Park Lane', { allergens: ['dairy'] }],
  ])('keeps what comes after or before the address: %s', (text, limits) => {
    const p = parse(text);
    expect(p.limits).toMatchObject(limits);
    expect(p.address).toMatch(/^(?:5 Linking Road|9 Park Lane)$/);
  });
  it('never loses an allergy it could not separate from the address', () => {
    expect(parse('deliver to Rose Villa (nut-free kitchen, egg allergy)').limits.allergens).toEqual(
      expect.arrayContaining(['egg', 'peanut', 'tree_nut']),
    );
  });

  it.each([
    'deliver to me in 30 minutes',
    'deliver at 8 pm',
    'deliver at the earliest',
    'deliver it at 7:30',
    'send it home',
    'deliver to the same address',
    'bring the total to 300 please',
    'food for 2 people, deliver to us',
    '2 plates of spicy street food',
    '3 rolls from Food Street',
    'what address is on my order?',
    'order something spicy',
  ])('finds no address in "%s"', (t) => expect(parse(t).address).toBeNull());

  it('says when a place has no address on file', () => {
    expect(parse('deliver to my office')).toMatchObject({ action: 'address', address: null });
    expect(parse('order dosa, deliver to my office')).toMatchObject({
      action: 'order',
      address: null,
      place: 'my office',
      terms: ['dosa'],
    });
  });
  it('takes the whole reply once Genie has asked for the address', () => {
    expect(parse('12 Jain Nivas, Juhu', true)).toMatchObject({
      action: 'address',
      address: '12 Jain Nivas, Juhu',
      limits: {},
      quantity: null,
    });
    expect(parse('Rose Villa, 4th floor, no peanuts', true)).toMatchObject({
      address: 'Rose Villa, 4th floor',
      limits: { allergens: ['peanut'] },
    });
    expect(parse('never mind, show me pizza', true).address).toBeNull();
  });
});

describe('numbers that are not portions', () => {
  it.each([
    ['order a dosa at 8 pm', { quantity: null, terms: ['dosa'], later: true }],
    ['dosa by 8', { quantity: null, terms: ['dosa'], later: true }],
    ['order dosa for tomorrow', { quantity: null, terms: ['dosa'], later: true }],
    ['pizza for 4 at 9', { quantity: 4, terms: ['pizza'], later: true }],
    ['pizza in 30 minutes', { quantity: null, later: false }],
    ['chicken 65 please', { quantity: null, terms: ['chicken'] }],
    ['two chicken 65 and naan', { quantity: 2 }],
    ['masala dosa from Dosa Cafe 21 please', { quantity: null, from: 'dosa cafe 21' }],
    ['3 masala dosas from Dosa Cafe 21 please', { quantity: 3, from: 'dosa cafe 21' }],
    ['show me the Dosa Cafe 21 menu', { quantity: null, from: 'dosa cafe 21' }],
    ['masala dosa at Dosa Cafe 8 please', { quantity: null, from: 'dosa cafe 8' }],
    ['paneer roll 2 plates', { quantity: 2, terms: ['paneer', 'roll'] }],
  ])('%s', (text, want) => expect(parse(text)).toMatchObject(want));
});

describe('a question that also states a limit', () => {
  it.each([
    ["I'm allergic to peanuts, is this safe?", { allergens: ['peanut'] }],
    ["is it safe, I'm allergic to nuts", { allergens: ['peanut', 'tree_nut'] }],
    ['is it safe for a peanut allergy?', { allergens: ['peanut'] }],
    ['I am allergic to dairy. Does it contain milk?', { allergens: ['dairy'] }],
    ['is the paneer roll gluten free? I have a soy allergy', { allergens: ['soy'] }],
    ['I am jain, is it jain?', { diet: 'jain' }],
    ['under 300 please, is it spicy?', { maxPrice: 300 }],
    // The question alone asks for nothing.
    ['is it spicy or mild?', {}],
    ['is this vegan?', {}],
    ['is it veg or non veg?', {}],
    ['is this nut-free?', {}],
    ['does it contain peanuts?', {}],
  ])('%s', (text, limits) => {
    const p = parse(text);
    expect(p.action).toBe('about');
    expect(p.limits).toEqual(limits);
  });
  it('asks about the dish that was named, not the allergen', () => {
    expect(parse('does the paneer roll have peanuts?').terms).toEqual(['paneer', 'roll']);
    expect(parse('how spicy is the paneer roll?').terms).toEqual(['paneer', 'roll']);
    expect(parse('no onions please. how spicy is it?')).toMatchObject({
      terms: [],
      avoid: ['onions'],
    });
  });
});
