-- A run post's painting, its route painted in. Encrypted content: the JPEG, sealed under the author's key.
-- Removing the route card or deleting the post clears it; deleting the account cascades the post.
-- Older Web never reads or writes this column.
ALTER TABLE "health_post" ADD COLUMN "painting_encrypted" TEXT;
