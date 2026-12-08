'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { Loader2, Copy, Download, Megaphone } from 'lucide-react';
import { CHANNEL_URL } from '@/lib/marketing/channel-posts';

interface ChatLinkRow {
  service: string;
  price: number;
  link: string;
}

interface ChannelPostRow {
  id: string;
  title: string | null;
  body_text: string;
  link_url: string | null;
  status: 'draft' | 'copied' | 'posted';
  created_at: string;
  posted_at: string | null;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Clipboard API unavailable (non-secure context) — textarea fallback.
    const el = document.createElement('textarea');
    el.value = text;
    document.body.appendChild(el);
    el.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    document.body.removeChild(el);
    return ok;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong';
}

async function readError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    return body.error ?? `Request failed (${res.status})`;
  } catch {
    return `Request failed (${res.status})`;
  }
}

export default function MarketingPage() {
  const t = useTranslations('Marketing.page');

  // --- (a) AI Copywriter -------------------------------------------
  const [offerText, setOfferText] = useState('');
  const [versions, setVersions] = useState<string[]>([]);
  const [copywriterLoading, setCopywriterLoading] = useState(false);
  const [copywriterError, setCopywriterError] = useState<string | null>(null);
  const [copiedVersion, setCopiedVersion] = useState<number | null>(null);

  async function generateVersions() {
    setCopywriterLoading(true);
    setCopywriterError(null);
    setVersions([]);
    try {
      const res = await fetch('/api/marketing/copywriter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerText }),
      });
      if (!res.ok) throw new Error(await readError(res));
      const body = (await res.json()) as { versions: string[] };
      setVersions(body.versions ?? []);
    } catch (err) {
      setCopywriterError(errorMessage(err));
    } finally {
      setCopywriterLoading(false);
    }
  }

  // --- (b) Translator ------------------------------------------------
  const [translateText, setTranslateText] = useState('');
  const [translation, setTranslation] = useState<{
    ur: string;
    urRoman: string;
  } | null>(null);
  const [translateLoading, setTranslateLoading] = useState(false);
  const [translateError, setTranslateError] = useState<string | null>(null);
  const [copiedTranslation, setCopiedTranslation] = useState<string | null>(
    null,
  );

  async function translate() {
    setTranslateLoading(true);
    setTranslateError(null);
    setTranslation(null);
    try {
      const res = await fetch('/api/marketing/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: translateText }),
      });
      if (!res.ok) throw new Error(await readError(res));
      const body = (await res.json()) as { ur: string; urRoman: string };
      setTranslation(body);
    } catch (err) {
      setTranslateError(errorMessage(err));
    } finally {
      setTranslateLoading(false);
    }
  }

  // --- (c) Offer Poster ----------------------------------------------
  const [headline, setHeadline] = useState('');
  const [subline, setSubline] = useState('');
  const [priceText, setPriceText] = useState('');
  const [phone, setPhone] = useState('');
  const [poster, setPoster] = useState<{
    svg: string;
    downloadName: string;
  } | null>(null);
  const [posterLoading, setPosterLoading] = useState(false);
  const [posterError, setPosterError] = useState<string | null>(null);

  async function buildPoster() {
    setPosterLoading(true);
    setPosterError(null);
    try {
      const res = await fetch('/api/marketing/poster', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ headline, subline, priceText, phone }),
      });
      if (!res.ok) throw new Error(await readError(res));
      setPoster((await res.json()) as { svg: string; downloadName: string });
    } catch (err) {
      setPosterError(errorMessage(err));
    } finally {
      setPosterLoading(false);
    }
  }

  function downloadPoster() {
    if (!poster) return;
    const blob = new Blob([poster.svg], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = poster.downloadName;
    a.click();
    URL.revokeObjectURL(url);
  }

  // --- (d) Chat Links -------------------------------------------------
  const [chatLinks, setChatLinks] = useState<ChatLinkRow[]>([]);
  const [businessPhone, setBusinessPhone] = useState<string | null>(null);
  const [embedSnippet, setEmbedSnippet] = useState('');
  const [chatLinksError, setChatLinksError] = useState<string | null>(null);
  const [chatLinksLoading, setChatLinksLoading] = useState(true);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const fetchChatLinks = useCallback(async () => {
    setChatLinksLoading(true);
    setChatLinksError(null);
    try {
      const res = await fetch('/api/marketing/chat-links');
      if (!res.ok) throw new Error(await readError(res));
      const body = (await res.json()) as {
        businessPhone: string;
        links: ChatLinkRow[];
        embedSnippet: string;
      };
      setBusinessPhone(body.businessPhone);
      setChatLinks(body.links ?? []);
      setEmbedSnippet(body.embedSnippet ?? '');
    } catch (err) {
      setChatLinksError(errorMessage(err));
    } finally {
      setChatLinksLoading(false);
    }
  }, []);

  // --- (e) Channel Posts ----------------------------------------------
  const [posts, setPosts] = useState<ChannelPostRow[]>([]);
  const [postsError, setPostsError] = useState<string | null>(null);
  const [postsLoading, setPostsLoading] = useState(true);
  const [newTitle, setNewTitle] = useState('');
  const [newBody, setNewBody] = useState('');
  const [newLink, setNewLink] = useState('');
  const [creating, setCreating] = useState(false);
  const [postActionError, setPostActionError] = useState<string | null>(null);
  const [copiedPostId, setCopiedPostId] = useState<string | null>(null);

  const fetchPosts = useCallback(async () => {
    setPostsLoading(true);
    setPostsError(null);
    try {
      const res = await fetch('/api/marketing/channel-posts');
      if (!res.ok) throw new Error(await readError(res));
      const body = (await res.json()) as { posts: ChannelPostRow[] };
      setPosts(body.posts ?? []);
    } catch (err) {
      setPostsError(errorMessage(err));
    } finally {
      setPostsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchChatLinks();
    void fetchPosts();
  }, [fetchChatLinks, fetchPosts]);

  async function createPost() {
    setCreating(true);
    setPostActionError(null);
    try {
      const res = await fetch('/api/marketing/channel-posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: newTitle,
          body_text: newBody,
          link_url: newLink,
        }),
      });
      if (!res.ok) throw new Error(await readError(res));
      setNewTitle('');
      setNewBody('');
      setNewLink('');
      await fetchPosts();
    } catch (err) {
      setPostActionError(errorMessage(err));
    } finally {
      setCreating(false);
    }
  }

  async function setPostStatus(id: string, status: 'copied' | 'posted') {
    setPostActionError(null);
    try {
      const res = await fetch(`/api/marketing/channel-posts/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error(await readError(res));
      await fetchPosts();
    } catch (err) {
      setPostActionError(errorMessage(err));
    }
  }

  async function copyPostText(post: ChannelPostRow) {
    const text = [post.title, post.body_text, post.link_url]
      .map((part) => (part ?? '').trim())
      .filter(Boolean)
      .join('\n\n');
    if (await copyText(text)) {
      setCopiedPostId(post.id);
      // The text was copied — the agent will paste it on the Channel
      // by hand, so record that step.
      await setPostStatus(post.id, 'copied');
    }
  }

  async function deletePost(id: string) {
    setPostActionError(null);
    try {
      const res = await fetch(`/api/marketing/channel-posts/${id}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error(await readError(res));
      await fetchPosts();
    } catch (err) {
      setPostActionError(errorMessage(err));
    }
  }

  return (
    <div className="flex flex-col gap-6 p-4 lg:p-6">
      <div>
        <h1 className="text-2xl font-semibold text-foreground">
          {t('title')}
        </h1>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      {/* (a) AI Copywriter */}
      <Card>
        <CardHeader>
          <CardTitle>{t('copywriter.title')}</CardTitle>
          <CardDescription>{t('copywriter.description')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Label htmlFor="offer-text">{t('copywriter.offerLabel')}</Label>
          <Textarea
            id="offer-text"
            value={offerText}
            onChange={(e) => setOfferText(e.target.value)}
            placeholder={t('copywriter.offerPlaceholder')}
            rows={3}
          />
          <div>
            <Button
              onClick={generateVersions}
              disabled={copywriterLoading || !offerText.trim()}
            >
              {copywriterLoading && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              {t('copywriter.generate')}
            </Button>
          </div>
          {copywriterError && (
            <p className="text-sm text-destructive">{copywriterError}</p>
          )}
          {versions.length > 0 && (
            <ul className="flex flex-col gap-2">
              {versions.map((version, i) => (
                <li key={i}>
                  <button
                    type="button"
                    onClick={async () => {
                      if (await copyText(version)) {
                        setCopiedVersion(i);
                        setTimeout(() => setCopiedVersion(null), 2000);
                      }
                    }}
                    className="w-full rounded-lg border border-border bg-muted/50 p-3 text-left text-sm text-foreground hover:bg-muted"
                    title={t('copywriter.clickToCopy')}
                  >
                    <span className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
                      <span>
                        {t('copywriter.version', { n: i + 1 })} ·{' '}
                        {version.length} / 300
                      </span>
                      <span>
                        {copiedVersion === i
                          ? t('common.copied')
                          : t('common.copy')}
                      </span>
                    </span>
                    {version}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* (b) Translator */}
      <Card>
        <CardHeader>
          <CardTitle>{t('translator.title')}</CardTitle>
          <CardDescription>{t('translator.description')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Label htmlFor="translate-text">{t('translator.inputLabel')}</Label>
          <Textarea
            id="translate-text"
            value={translateText}
            onChange={(e) => setTranslateText(e.target.value)}
            placeholder={t('translator.inputPlaceholder')}
            rows={3}
          />
          <div>
            <Button
              onClick={translate}
              disabled={translateLoading || !translateText.trim()}
            >
              {translateLoading && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              {t('translator.translate')}
            </Button>
          </div>
          {translateError && (
            <p className="text-sm text-destructive">{translateError}</p>
          )}
          {translation && (
            <div className="grid gap-3 md:grid-cols-2">
              {(
                [
                  ['ur', translation.ur, t('translator.urdu')],
                  ['urRoman', translation.urRoman, t('translator.romanUrdu')],
                ] as const
              ).map(([key, value, label]) => (
                <div
                  key={key}
                  className="rounded-lg border border-border bg-muted/50 p-3"
                >
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-sm font-medium text-foreground">
                      {label}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={async () => {
                        if (await copyText(value)) {
                          setCopiedTranslation(key);
                          setTimeout(() => setCopiedTranslation(null), 2000);
                        }
                      }}
                    >
                      <Copy className="mr-1 h-3 w-3" />
                      {copiedTranslation === key
                        ? t('common.copied')
                        : t('common.copy')}
                    </Button>
                  </div>
                  <p
                    className="text-sm whitespace-pre-wrap text-foreground"
                    dir={key === 'ur' ? 'rtl' : 'ltr'}
                  >
                    {value}
                  </p>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* (c) Offer Poster */}
      <Card>
        <CardHeader>
          <CardTitle>{t('poster.title')}</CardTitle>
          <CardDescription>{t('poster.description')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">
            {t('poster.templateNote')}
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="poster-headline">
                {t('poster.headlineLabel')}
              </Label>
              <Input
                id="poster-headline"
                value={headline}
                onChange={(e) => setHeadline(e.target.value)}
                placeholder={t('poster.headlinePlaceholder')}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="poster-subline">{t('poster.sublineLabel')}</Label>
              <Input
                id="poster-subline"
                value={subline}
                onChange={(e) => setSubline(e.target.value)}
                placeholder={t('poster.sublinePlaceholder')}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="poster-price">{t('poster.priceLabel')}</Label>
              <Input
                id="poster-price"
                value={priceText}
                onChange={(e) => setPriceText(e.target.value)}
                placeholder={t('poster.pricePlaceholder')}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="poster-phone">{t('poster.phoneLabel')}</Label>
              <Input
                id="poster-phone"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder={t('poster.phonePlaceholder')}
              />
            </div>
          </div>
          <div className="flex gap-2">
            <Button
              onClick={buildPoster}
              disabled={posterLoading || !headline.trim()}
            >
              {posterLoading && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              {t('poster.build')}
            </Button>
            {poster && (
              <Button variant="outline" onClick={downloadPoster}>
                <Download className="mr-2 h-4 w-4" />
                {t('poster.download')}
              </Button>
            )}
          </div>
          {posterError && (
            <p className="text-sm text-destructive">{posterError}</p>
          )}
          {poster && (
            <div className="max-w-md overflow-hidden rounded-lg border border-border">
              {/* Preview of the SVG we just generated (inputs are
                  XML-escaped by the poster builder). */}
              <div dangerouslySetInnerHTML={{ __html: poster.svg }} />
            </div>
          )}
        </CardContent>
      </Card>

      {/* (d) Chat Links */}
      <Card>
        <CardHeader>
          <CardTitle>{t('chatLinks.title')}</CardTitle>
          <CardDescription>{t('chatLinks.description')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">
            {t('chatLinks.storeNote')}
          </p>
          {chatLinksLoading && (
            <p className="text-sm text-muted-foreground">
              {t('common.loading')}
            </p>
          )}
          {chatLinksError && (
            <p className="text-sm text-destructive">{chatLinksError}</p>
          )}
          {!chatLinksLoading && !chatLinksError && (
            <>
              <p className="text-sm text-foreground">
                {t('chatLinks.businessPhone', {
                  phone: businessPhone ?? '',
                })}
              </p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('chatLinks.service')}</TableHead>
                    <TableHead>{t('chatLinks.price')}</TableHead>
                    <TableHead>{t('chatLinks.link')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {chatLinks.map((row) => (
                    <TableRow key={row.service}>
                      <TableCell>{row.service}</TableCell>
                      <TableCell>Rs {row.price}</TableCell>
                      <TableCell>
                        <a
                          href={row.link}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="break-all text-primary underline"
                        >
                          {row.link}
                        </a>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <Label>{t('chatLinks.snippetLabel')}</Label>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={async () => {
                      if (await copyText(embedSnippet)) {
                        setCopiedSnippet(true);
                        setTimeout(() => setCopiedSnippet(false), 2000);
                      }
                    }}
                  >
                    <Copy className="mr-1 h-3 w-3" />
                    {copiedSnippet ? t('common.copied') : t('common.copy')}
                  </Button>
                </div>
                <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-muted/50 p-3 text-xs whitespace-pre-wrap text-foreground">
                  {embedSnippet}
                </pre>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* (e) Channel Posts */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Megaphone className="h-5 w-5" />
            {t('channelPosts.title')}
          </CardTitle>
          <CardDescription>{t('channelPosts.description')}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="text-xs text-muted-foreground">
            {t('channelPosts.noApiNote')}
          </p>
          <p className="text-sm text-foreground">
            <a
              href={CHANNEL_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary underline"
            >
              {CHANNEL_URL}
            </a>
          </p>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="post-title">{t('channelPosts.titleLabel')}</Label>
              <Input
                id="post-title"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder={t('channelPosts.titlePlaceholder')}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="post-body">{t('channelPosts.bodyLabel')}</Label>
              <Textarea
                id="post-body"
                value={newBody}
                onChange={(e) => setNewBody(e.target.value)}
                placeholder={t('channelPosts.bodyPlaceholder')}
                rows={4}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="post-link">{t('channelPosts.linkLabel')}</Label>
              <Input
                id="post-link"
                value={newLink}
                onChange={(e) => setNewLink(e.target.value)}
                placeholder={t('channelPosts.linkPlaceholder')}
              />
            </div>
            <div>
              <Button
                onClick={createPost}
                disabled={creating || !newBody.trim()}
              >
                {creating && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t('channelPosts.create')}
              </Button>
            </div>
            {postActionError && (
              <p className="text-sm text-destructive">{postActionError}</p>
            )}
          </div>
          {postsLoading && (
            <p className="text-sm text-muted-foreground">
              {t('common.loading')}
            </p>
          )}
          {postsError && (
            <p className="text-sm text-destructive">{postsError}</p>
          )}
          {!postsLoading && !postsError && posts.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {t('channelPosts.empty')}
            </p>
          )}
          {posts.length > 0 && (
            <ul className="flex flex-col gap-3">
              {posts.map((post) => (
                <li
                  key={post.id}
                  className="rounded-lg border border-border p-3"
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      {post.title || t('channelPosts.untitled')}
                    </span>
                    <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                      {t(`channelPosts.status.${post.status}`)}
                    </span>
                  </div>
                  <p className="text-sm whitespace-pre-wrap text-foreground">
                    {post.body_text}
                  </p>
                  {post.link_url && (
                    <p className="mt-1 text-xs break-all text-muted-foreground">
                      {post.link_url}
                    </p>
                  )}
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void copyPostText(post)}
                    >
                      <Copy className="mr-1 h-3 w-3" />
                      {copiedPostId === post.id
                        ? t('common.copied')
                        : t('channelPosts.copyText')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void setPostStatus(post.id, 'posted')}
                      disabled={post.status === 'posted'}
                    >
                      {t('channelPosts.markPosted')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void deletePost(post.id)}
                    >
                      {t('common.delete')}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
