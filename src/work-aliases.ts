import type { WorkAlias } from "./types.js";

/** Curated leads are audit data, not proof that two editions are translations. */
export const WORK_ALIASES: WorkAlias[] = [
  {
    requestedTitle: "生命与记忆的矛盾性",
    requestedAuthor: "福冈伸一",
    chinese: {
      title: "生命与记忆的矛盾性",
      author: "福冈伸一",
      isbn: "9787221183590",
    },
    original: {
      title: "生命と記憶のパラドクス 福岡ハカセ、66の小さな発見",
      author: "福岡伸一",
      isbns: ["9784163756707", "9784167903244"],
    },
    relation: "candidate",
    evidence: [
      "https://books.bunshun.jp/ud/book/num/9784163756707",
      "https://weread.qq.com/web/search/global?keyword=%E7%94%9F%E5%91%BD%E4%B8%8E%E8%AE%B0%E5%BF%86%E7%9A%84%E7%9F%9B%E7%9B%BE%E6%80%A7",
    ],
  },
];

function normalize(value: string): string {
  return value.toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

export function findWorkAlias(title: string, author?: string): WorkAlias | undefined {
  const normalizedTitle = normalize(title);
  return WORK_ALIASES.find((alias) => {
    if (normalize(alias.requestedTitle) !== normalizedTitle) return false;
    return !author || normalize(alias.requestedAuthor ?? "") === normalize(author);
  });
}
