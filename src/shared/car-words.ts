/** Словник пошуку машин. Це не тексти інтерфейсу, тому перекладати їх не треба. */

const COLORS: [RegExp, string][] = [
  [/^(чорн|черн|чёрн|black)/, 'black'], [/^(біл|бел|white)/, 'white'], [/^(сір|сер|срібл|grey|gray|silver)/, 'grey'], [/^(син|блакит|голуб|blue)/, 'blue'],
  [/^(червон|красн|red$)/, 'red'], [/^(зелен|green)/, 'green'], [/^(жовт|желт|жёлт|yellow)/, 'yellow'], [/^(помаранч|оранж|orange)/, 'orange'],
  [/^(фіолет|фиолет|purple|violet)/, 'purple'], [/^(коричн|brown)/, 'brown'], [/^(рожев|розов|pink)/, 'pink'], [/^(золот|gold)/, 'gold']
]
const BRANDS: [RegExp, string][] = [
  [/^бмв/, 'bmw'], [/^ауд[іи]/, 'audi'], [/^мерс/, 'mercedes'], [/^порш/, 'porsche'], [/^тойот/, 'toyota'], [/^ніс+ан|^нис+ан/, 'nissan'], [/^мустанг/, 'mustang'],
  [/^ламб/, 'lamborghini'], [/^фер+ар/, 'ferrari'], [/^хонд/, 'honda'], [/^субар/, 'subaru'], [/^форд/, 'ford'], [/^супр/, 'supra'], [/^гольф/, 'golf']
]
const STOP_WORDS = new Set(['тільки', 'лише', 'только', 'лишь', 'only', 'the', 'авто', 'машина', 'машину', 'машини', 'машины', 'тачка', 'тачку', 'з', 'с', 'та', 'і', 'и'])
const LOOKALIKE: Record<string, string> = { а: 'a', в: 'b', с: 'c', е: 'e', м: 'm', к: 'k', х: 'x', т: 't', о: 'o', р: 'p', і: 'i' }

/** «Чорна М3» і «black m3» мають означати одне й те саме. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word && !STOP_WORDS.has(word))
    .map((word) => {
      const known = [...COLORS, ...BRANDS].find(([pattern]) => pattern.test(word))?.[1]
      // «м3», набране кирилицею, виглядає так само, як «m3».
      return known ?? (/\d/.test(word) ? [...word].map((c) => LOOKALIKE[c] ?? c).join('') : word)
    })
}
