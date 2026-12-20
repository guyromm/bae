-- down of 0002_app_dev_trust: restores schema version 1 ('app_data_guard')
DROP TABLE "app_commit_sig";

DROP TABLE "app_trust";

DROP TABLE "dev_trust";

DROP TABLE "github_account";

DROP TABLE "github_signing_key";
