CREATE TABLE "comment" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"node_id" uuid NOT NULL,
	"author_id" text NOT NULL,
	"body" text NOT NULL,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "comment_body_ck" CHECK (length("comment"."body") between 1 and 4000)
);
--> statement-breakpoint
ALTER TABLE "comment" ADD CONSTRAINT "comment_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "comment_node_idx" ON "comment" USING btree ("node_id","created_at");--> statement-breakpoint
ALTER PUBLICATION powersync ADD TABLE comment;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'powersync_role') THEN
    GRANT SELECT ON comment TO powersync_role;
  END IF;
END
$$;
