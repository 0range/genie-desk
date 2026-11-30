CREATE TABLE `relay_invites` (
  `sid` text PRIMARY KEY NOT NULL,
  `proof_hash` text NOT NULL,
  `client_hash` text,
  `invite_expires` integer NOT NULL,
  `expires` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `relay_invites_expiry` ON `relay_invites` (`expires`);
--> statement-breakpoint
CREATE TABLE `relay_messages` (
  `sid` text NOT NULL REFERENCES `relay_invites` (`sid`) ON DELETE CASCADE,
  `rid` text NOT NULL,
  `request_box` text NOT NULL,
  `result_box` text,
  `created` integer NOT NULL,
  `expires` integer NOT NULL,
  `lease_until` integer DEFAULT 0 NOT NULL,
  PRIMARY KEY (`sid`, `rid`)
);
--> statement-breakpoint
CREATE INDEX `relay_messages_expiry` ON `relay_messages` (`expires`);
--> statement-breakpoint
CREATE INDEX `relay_messages_session_expiry` ON `relay_messages` (`sid`, `expires`);
--> statement-breakpoint
CREATE INDEX `relay_messages_ready` ON `relay_messages` (`lease_until`, `created`) WHERE `result_box` IS NULL;
