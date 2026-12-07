import { usePowerSync, useQuery } from "@powersync/react";
import { COMMENT_MAX_LENGTH, DEMO_USERS, type DemoUserId } from "@sync/shared";
import { Fragment, useRef, useState, type KeyboardEvent } from "react";
import { USER_COLORS } from "../collab.ts";
import { addComment, deleteComment, setCommentResolved, type CommentRow } from "../data.ts";

type Props = { nodeId: string; workspaceId: string; userId: DemoUserId; canEdit: boolean; isOwner: boolean };

const nameOf = (id: string) => DEMO_USERS[id as DemoUserId]?.name ?? id;
const MENTION = /(?<![\w@])@([a-z0-9_-]+)/gi;
const time = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function Comments({ nodeId, workspaceId, userId, canEdit, isOwner }: Props) {
  const db = usePowerSync();
  const { data: comments } = useQuery<CommentRow>("SELECT * FROM comment WHERE node_id = ? ORDER BY created_at, id", [nodeId]);
  const { data: members } = useQuery<{ user_id: string }>("SELECT user_id FROM workspace_members WHERE workspace_id = ?", [workspaceId]);
  const [showResolved, setShowResolved] = useState(false);
  const open = comments.filter((c) => !c.resolved_at);
  const resolved = comments.length - open.length;
  const visible = showResolved ? comments : open;

  return (
    <section className="comments" aria-label="Comments">
      <header className="comments-header">
        <h3>Comments {open.length > 0 && <span className="count">{open.length}</span>}</h3>
        {resolved > 0 && (
          <button className="link" onClick={() => setShowResolved((v) => !v)}>
            {showResolved ? "Hide" : "Show"} {resolved} resolved
          </button>
        )}
      </header>
      {visible.map((c) => {
        const mine = c.author_id === userId;
        return (
          <article key={c.id} className={`comment ${c.resolved_at ? "resolved" : ""}`}>
            <span className="avatar" style={{ background: USER_COLORS[c.author_id as DemoUserId] ?? "var(--muted)" }}>
              {nameOf(c.author_id!)[0]}
            </span>
            <div className="comment-main">
              <div className="comment-meta">
                <strong>{nameOf(c.author_id!)}</strong>
                <time dateTime={c.created_at!}>{time.format(new Date(c.created_at!))}</time>
                <span className="spacer" />
                {(mine || canEdit) && (
                  <button onClick={() => setCommentResolved(db, c.id, !c.resolved_at)}>{c.resolved_at ? "Reopen" : "Resolve"}</button>
                )}
                {(mine || isOwner) && (
                  <button aria-label="Delete comment" onClick={() => deleteComment(db, c.id)}>
                    Delete
                  </button>
                )}
              </div>
              <p className="comment-body">
                <Body text={c.body!} userId={userId} />
              </p>
            </div>
          </article>
        );
      })}
      <Composer
        candidates={members.map((m) => m.user_id).filter((u) => u !== userId)}
        onSubmit={(body) => addComment(db, nodeId, userId, body)}
      />
    </section>
  );
}

function Body({ text, userId }: { text: string; userId: string }) {
  const parts = text.split(MENTION);
  // split with one capture group alternates: text, mention, text, ...
  return parts.map((part, i) =>
    i % 2 ? (
      <span key={i} className={`mention ${part.toLowerCase() === userId ? "me" : ""}`}>
        @{nameOf(part.toLowerCase())}
      </span>
    ) : (
      <Fragment key={i}>{part}</Fragment>
    ),
  );
}

/** Textarea with @-autocomplete over workspace members. Enter sends, Shift+Enter adds a line. */
function Composer({ candidates, onSubmit }: { candidates: string[]; onSubmit: (body: string) => Promise<unknown> }) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  const matches = query === null ? [] : candidates.filter((u) => u.startsWith(query) || nameOf(u).toLowerCase().startsWith(query));

  const sync = (value: string, caret: number) => {
    setText(value);
    const m = /(?:^|\s)@([\w-]*)$/.exec(value.slice(0, caret));
    setQuery(m ? m[1]!.toLowerCase() : null);
    setActive(0);
  };

  const pick = (user: string) => {
    const el = ref.current!;
    const caret = el.selectionStart;
    const before = text.slice(0, caret).replace(/@[\w-]*$/, `@${user} `);
    const value = before + text.slice(caret);
    setText(value);
    setQuery(null);
    requestAnimationFrame(() => el.setSelectionRange(before.length, before.length));
  };

  const submit = async () => {
    if (!text.trim()) return;
    await onSubmit(text);
    setText("");
    setQuery(null);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (matches.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => (a + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(matches[active]!);
        return;
      }
      if (e.key === "Escape") return setQuery(null);
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <div className="composer">
      <div className="composer-input">
        <textarea
          ref={ref}
          rows={2}
          value={text}
          maxLength={COMMENT_MAX_LENGTH}
          placeholder="Add a comment… type @ to mention"
          aria-label="New comment"
          aria-autocomplete="list"
          aria-expanded={matches.length > 0}
          onChange={(e) => sync(e.target.value, e.target.selectionStart)}
          onKeyDown={onKeyDown}
          onBlur={() => setQuery(null)}
        />
        {matches.length > 0 && (
          <ul className="mention-menu" role="listbox">
            {matches.map((u, i) => (
              <li
                key={u}
                role="option"
                aria-selected={i === active}
                className={i === active ? "active" : ""}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(u);
                }}
              >
                <span className="avatar sm" style={{ background: USER_COLORS[u as DemoUserId] ?? "var(--muted)" }}>
                  {nameOf(u)[0]}
                </span>
                {nameOf(u)} <span className="muted">@{u}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <button className="send" disabled={!text.trim()} onClick={() => void submit()}>
        Comment
      </button>
    </div>
  );
}
