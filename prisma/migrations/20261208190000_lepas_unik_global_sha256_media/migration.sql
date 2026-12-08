-- Lepas indeks unik global pada sha256 agar tiap unggahan memiliki kepemilikan & kategori sendiri.
-- Indeks non-unik pada sha256 dan objectKey ditambahkan untuk lookup blob fisik & penghapusan aman.

SET @idx_sha_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'media_objects'
    AND INDEX_NAME = 'media_objects_sha256_idx'
);
SET @sql_add_sha_idx := IF(
  @idx_sha_exists = 0,
  'CREATE INDEX `media_objects_sha256_idx` ON `media_objects`(`sha256`)',
  'SELECT 1'
);
PREPARE stmt_add_sha FROM @sql_add_sha_idx;
EXECUTE stmt_add_sha;
DEALLOCATE PREPARE stmt_add_sha;

SET @uniq_sha_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'media_objects'
    AND INDEX_NAME = 'media_objects_sha256_key'
);
SET @sql_drop_sha_uniq := IF(
  @uniq_sha_exists > 0,
  'DROP INDEX `media_objects_sha256_key` ON `media_objects`',
  'SELECT 1'
);
PREPARE stmt_drop_sha FROM @sql_drop_sha_uniq;
EXECUTE stmt_drop_sha;
DEALLOCATE PREPARE stmt_drop_sha;

SET @idx_obj_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'media_objects'
    AND INDEX_NAME = 'media_objects_objectKey_idx'
);
SET @sql_add_obj_idx := IF(
  @idx_obj_exists = 0,
  'CREATE INDEX `media_objects_objectKey_idx` ON `media_objects`(`objectKey`)',
  'SELECT 1'
);
PREPARE stmt_add_obj FROM @sql_add_obj_idx;
EXECUTE stmt_add_obj;
DEALLOCATE PREPARE stmt_add_obj;
