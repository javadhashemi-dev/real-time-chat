-- Switch Message author identifier from nickname to email
ALTER TABLE "Message" RENAME COLUMN "nickname" TO "email";