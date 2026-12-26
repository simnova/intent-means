const GENERIC_TOKENS = new Set([
  'src',
  'lib',
  'libs',
  'app',
  'apps',
  'package',
  'packages',
  'test',
  'tests',
  'spec',
  'index',
  'main',
  'type',
  'types',
  'route',
  'routes',
  'tsx',
  'jsx',
  'json',
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'only',
  'not',
  'are',
  'its',
  'per',
  'any',
  'all',
  'one',
  'into',
  'when',
  'what',
  'they',
  'them',
  'than',
  'has',
  'have',
  'can',
  'may',
  'must',
  'never',
]);

function relevanceTokens(text: string): Set<string> {
  const words = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return new Set(
    words
      .filter((word) => word.length >= 3 && !GENERIC_TOKENS.has(word))
      .map((word) => word.slice(0, 6)),
  );
}

export type RelevanceQueryPart = {
  text: string;
  weight: number;
};

export type RankedByRelevance<T> = {
  item: T;
  score: number;
};

export function rankByRelevance<T>(
  items: readonly T[],
  query: readonly RelevanceQueryPart[],
  describe: (item: T) => readonly RelevanceQueryPart[],
): Array<RankedByRelevance<T>> {
  const queryWeights = new Map<string, number>();
  for (const part of query) {
    for (const token of relevanceTokens(part.text)) {
      queryWeights.set(token, Math.max(queryWeights.get(token) ?? 0, part.weight));
    }
  }

  const documents = items.map((item) => {
    const tokens = new Map<string, number>();
    for (const field of describe(item)) {
      const fieldTokens = relevanceTokens(field.text);
      const fieldWeight = field.weight / Math.sqrt(Math.max(1, fieldTokens.size));
      for (const token of fieldTokens) {
        tokens.set(token, Math.max(tokens.get(token) ?? 0, fieldWeight));
      }
    }
    return tokens;
  });

  const documentFrequency = new Map<string, number>();
  for (const document of documents) {
    for (const token of document.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }

  return items
    .map((item, index) => {
      let score = 0;
      for (const [token, fieldWeight] of documents[index] ?? []) {
        const queryWeight = queryWeights.get(token);
        if (queryWeight !== undefined) {
          score += (queryWeight * fieldWeight) / (documentFrequency.get(token) ?? 1);
        }
      }
      return { item, index, score: Math.round(score * 1000) };
    })
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ item, score }) => ({ item, score }));
}
