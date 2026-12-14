-- Tambah kolom `reasoningEffort` pada `ai_settings` untuk mengatur tingkat
-- penalaran (`reasoning_effort`) yang dikirim ke gateway 9Router.
-- Nilai `medium` mengisi baris yang sudah ada; NULL berarti parameter tidak
-- dikirim sehingga upstream memakai default dari providernya sendiri.
ALTER TABLE `ai_settings`
  ADD COLUMN `reasoningEffort` VARCHAR(191) NULL DEFAULT 'medium';
