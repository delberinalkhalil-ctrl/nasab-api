-- One synced copy of each person's family (the same backup format the phone and the website use),
-- so the same account opens the same family on every device. Photos are stored one by one so a
-- small edit does not upload every photo again.
CREATE TABLE family_cloud (
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  rev         integer NOT NULL DEFAULT 0,
  data        jsonb NOT NULL,
  device      text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE family_cloud_photos (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  photo_id    text NOT NULL,
  data_url    text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, photo_id)
);
