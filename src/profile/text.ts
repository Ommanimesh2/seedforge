import type { Faker } from '@faker-js/faker'

const corpora = new WeakMap<Faker, string>()

/** A long run of words to cut generated text from (built once per faker instance). */
export function corpus(faker: Faker): string {
  let c = corpora.get(faker)
  if (!c) {
    c = faker.lorem.words(40_000)
    corpora.set(faker, c)
  }
  return c
}

/** A length >= 1 drawn from a lognormal distribution with the given mean. */
export function lognormalLength(faker: Faker, mean: number): number {
  const sigma = 0.8
  const mu = Math.log(Math.max(1, mean)) - (sigma * sigma) / 2
  const u1 = Math.max(1e-12, faker.number.float({ min: 0, max: 1 }))
  const u2 = faker.number.float({ min: 0, max: 1 })
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
  return Math.max(1, Math.round(Math.exp(mu + sigma * z)))
}

/** Text of about `mean` characters: random characters when short, words when longer. */
export function makeText(faker: Faker, mean: number, maxLen = 60_000): string {
  const len = Math.min(maxLen, lognormalLength(faker, mean))
  if (len < 12) return faker.string.alphanumeric(len)
  const c = corpus(faker)
  const l = Math.min(len, c.length - 1)
  const start = faker.number.int({ min: 0, max: c.length - l - 1 })
  return c.slice(start, start + l).trim() || c.slice(0, l)
}
