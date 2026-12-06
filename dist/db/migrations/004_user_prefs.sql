-- Per-person display preferences, so the app looks the same on every device a person signs in on.
-- { template, cardStyle, lineStyle, textSize: s|m|l|xl, highContrast, setupDone }
ALTER TABLE users ADD COLUMN prefs jsonb NOT NULL DEFAULT '{}';
