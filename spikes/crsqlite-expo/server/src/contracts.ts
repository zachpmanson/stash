/** Browser-safe DTOs only. Never add local paths, media bytes or raw HTML here. */
export type WebFolder = {
  id: string;
  name: string;
  icon: string;
  created_at: number;
  archived_at: number | null;
  layout: string;
};
export type WebItem = {
  id: string;
  type: string;
  title: string | null;
  content: string | null;
  description: string | null;
  article_text: string | null;
  /** Safe URL detail only; opaque precondition for updating the saved title/body. */
  articleRevision?: string;
  /** Present and true only while a background fetch is running. */
  articlePending?: boolean;
  /** The saved article has a formatted copy; the markup itself is never sent. */
  articleHasHtml?: true;
  /** Compares formatting without sending the saved markup. URL detail only. */
  articleHtmlHash?: string;
  articleHasRecipe?: true;
  created_at: number;
  archived_at: number | null;
  folderIds: string[];
  mediaUnavailable: boolean;
  /** Item-scoped, same-origin authenticated derivatives only; never disk paths. */
  image?: { state: "pending" } | { state: "available"; previewUrl: string; thumbnailUrl: string };
  /** Bounded plaintext preview; list responses never include full content. */
  excerpt?: string | null;
  domain?: string | null;
};
export type LinkArticle = { title: string | null; article_text: string | null };
export type LinkArticleResult = LinkArticle & {
  /** Short-lived, server-side reference; present only for a formatted result. */
  articleToken?: string;
  articleHtmlHash?: string;
};
export type WebItemPage = { items: WebItem[]; hasMore: boolean };
export type Created = { id: string };
