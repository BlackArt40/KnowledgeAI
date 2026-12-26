<script setup lang="ts">
// 模型配置（settings/models tab）优化版：
// 预设预填 Base URL 与推荐模型、实时 URL 归一化预览、远程模型拉取点选（失败可手动降级）、
// 保存前草稿测试、编辑留空保留密钥；修正原组件错贴的按钮/徽章 i18n 标签。
import { useModelSettings } from "@/views/settings/useModelSettings";
import ModelSettingsItem from "./ModelSettingsItem.vue";

const {
  t, providers, models, loading, actionError, busyRowId, testingId, testResults,
  showForm, editingId, editingMaskedKey, form, formError, addBusy,
  fetchBusy, fetchSummary, fetchError, remoteModels, modelFilter, filteredRemoteModels,
  draftTesting, draftTest, currentPreset, dialogTitle, previewChatUrl,
  urlNoteTexts, isLocalhostUrl, namePlaceholder, chatOptions,
  formatTestTime, openAdd, openEdit, onProviderChange, trimKey,
  runDraftTest, fetchRemote, submit, toggleEnabled, setDefault, runSavedTest, remove,
} = useModelSettings();
</script>

<template>
  <div class="ms-root">
    <p
      v-if="actionError"
      class="ms-alert"
      role="alert"
    >
      {{ actionError }}
    </p>
    <div class="ms-card">
      <div class="ms-card-head">
        <h3>{{ t("page.model-settings.externalAiModels") }}</h3>
        <el-button
          size="small"
          type="primary"
          data-testid="model-add-open"
          @click="openAdd"
        >
          + {{ t("page.model-settings.addModel") }}
        </el-button>
      </div>
      <p class="ms-intro">
        {{ t("page.model-settings.importOpenaiCompatibleModelsFromOpenai") }}
      </p>
      <p class="ms-note">
        {{ t("page.model-settings.embedSystemNote") }}
      </p>
      <div
        v-if="loading"
        class="ms-empty"
      >
        …
      </div>
      <div
        v-else-if="models.length === 0"
        class="ms-empty"
      >
        <p class="ms-empty-title">
          {{ t("page.model-settings.emptyModelsTitle") }}
        </p>
        <p class="ms-empty-desc">
          {{ t("page.model-settings.emptyModelsDesc") }}
        </p>
        <el-button
          type="primary"
          plain
          @click="openAdd"
        >
          + {{ t("page.model-settings.addExternalModel") }}
        </el-button>
      </div>
      <ModelSettingsItem
        v-for="m in models"
        v-else
        :key="m.id"
        :m="m"
        :busy="busyRowId === m.id"
        :testing="testingId === m.id"
        :feedback="testResults[m.id]"
        :tested-at-text="formatTestTime(m.lastTestedAt)"
        @toggle="toggleEnabled(m, $event)"
        @test="runSavedTest(m)"
        @default="setDefault(m)"
        @edit="openEdit(m)"
        @remove="remove(m.id)"
      />
    </div>
    <el-dialog
      v-model="showForm"
      :title="dialogTitle"
      width="660px"
      class="ms-dialog"
      data-testid="model-dialog"
    >
      <div class="ms-form">
        <div class="f-field">
          <span class="f-label">{{ t("page.model-settings.provider") }}</span>
          <div class="f-inline">
            <el-select
              v-model="form.provider"
              class="flex-1"
              :disabled="Boolean(editingId)"
              @change="onProviderChange"
            >
              <el-option
                v-for="p in providers"
                :key="p.id"
                :label="p.name"
                :value="p.id"
              />
            </el-select>
            <a
              v-if="currentPreset?.docsUrl"
              :href="currentPreset.docsUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="doc-link"
            >{{ t("page.model-settings.getApiKey") }} ↗</a>
          </div>
          <div
            v-if="currentPreset && (currentPreset.keyHint || currentPreset.chatModels.length)"
            class="preset-box"
          >
            <p
              v-if="currentPreset.keyHint"
              class="f-hint no-margin"
            >
              {{ currentPreset.keyHint }}
            </p>
            <div
              v-if="currentPreset.chatModels.length"
              class="chip-row"
            >
              <span class="f-hint">{{ t("page.model-settings.suggested") }}</span>
              <button
                v-for="cm in currentPreset.chatModels"
                :key="cm"
                type="button"
                class="chip-btn"
                :class="{ active: form.chatModel === cm }"
                @click="form.chatModel = cm"
              >
                {{ cm }}
              </button>
            </div>
          </div>
        </div>
        <div class="f-field">
          <span class="f-label">{{ t("page.model-settings.displayNameOptional") }}</span>
          <el-input
            v-model="form.name"
            :placeholder="namePlaceholder"
            data-testid="model-name-input"
          />
          <p class="f-hint">
            {{ t("page.model-settings.nameAutoHint") }}
          </p>
        </div>
        <div class="f-field">
          <span class="f-label">{{ t("page.model-settings.apiKey") }}</span>
          <el-input
            v-model="form.apiKey"
            type="password"
            show-password
            autocomplete="off"
            spellcheck="false"
            class="api-key-input"
            :placeholder="editingId && editingMaskedKey ? editingMaskedKey : (currentPreset?.keyPlaceholder || t('page.model-settings.skOrProviderKey'))"
            @blur="trimKey"
          />
          <p
            v-if="editingId && editingMaskedKey"
            class="f-hint"
          >
            {{ t("page.model-settings.keepKeyHint") }}
          </p>
        </div>
        <div class="f-field">
          <span class="f-label">{{ t("page.model-settings.baseUrl") }}</span>
          <el-input
            v-model="form.baseUrl"
            :placeholder="currentPreset?.baseUrl || 'https://api.example.com/v1'"
            class="base-url-input"
            spellcheck="false"
          />
          <div
            v-if="previewChatUrl"
            class="url-preview"
          >
            <div class="pv-top">
              <span class="pv-label">{{ t("page.model-settings.actualRequestPreview") }}</span>
              <code class="pv-url">POST {{ previewChatUrl }}</code>
            </div>
            <div
              v-if="urlNoteTexts.length"
              class="pv-notes"
            >
              <span
                v-for="(n, i) in urlNoteTexts"
                :key="i"
                class="pv-note"
              >{{ n }}</span>
            </div>
          </div>
          <p
            v-if="isLocalhostUrl"
            class="f-warn"
          >
            {{ t("page.model-settings.localhostSsrfHint") }}
          </p>
        </div>
        <div class="f-field">
          <span class="f-label">{{ t("page.model-settings.chatModel") }}</span>
          <el-select
            v-model="form.chatModel"
            filterable
            allow-create
            default-first-option
            clearable
            class="full-w"
            :placeholder="t('page.model-settings.enterOrFetchAModel')"
          >
            <el-option
              v-for="opt in chatOptions"
              :key="opt"
              :label="opt"
              :value="opt"
            />
          </el-select>
          <div class="fetch-row">
            <el-button
              size="small"
              :loading="fetchBusy"
              data-testid="model-fetch-list"
              @click="fetchRemote"
            >
              {{ fetchBusy ? t("page.model-settings.fetching") : t("page.model-settings.fetchAvailableModels") }}
            </el-button>
            <span
              v-if="fetchSummary"
              class="fetch-ok"
              role="status"
            >{{ fetchSummary }}</span>
          </div>
          <div
            v-if="fetchError"
            class="fetch-warn"
            role="status"
          >
            <p class="no-margin">
              {{ fetchError }}
            </p>
            <p class="no-margin mt4">
              {{ t("page.model-settings.fetchFallbackHint") }}
            </p>
          </div>
          <div
            v-if="remoteModels.length"
            class="remote-box"
          >
            <p class="f-hint">
              {{ t("page.model-settings.quickPickHint") }}
            </p>
            <input
              v-if="remoteModels.length > 10"
              v-model="modelFilter"
              type="text"
              class="filter-input"
              :placeholder="t('page.model-settings.filterModelsPlaceholder')"
            >
            <div class="remote-chips">
              <button
                v-for="rm in filteredRemoteModels"
                :key="rm"
                type="button"
                class="chip-btn"
                :class="{ active: form.chatModel === rm }"
                @click="form.chatModel = rm"
              >
                {{ rm }}
              </button>
            </div>
          </div>
        </div>
        <div class="draft-box">
          <div class="f-inline">
            <el-button
              :loading="draftTesting"
              :disabled="!previewChatUrl"
              data-testid="model-draft-test"
              @click="runDraftTest"
            >
              {{ t("page.model-settings.testConnection") }}
            </el-button>
            <span class="f-hint">{{ t("page.model-settings.testDraftCostHint") }}</span>
          </div>
          <div
            v-if="draftTest"
            class="feedback-box"
            :class="draftTest.ok ? 'ok-box' : 'err-box'"
            role="status"
            data-testid="model-draft-result"
          >
            {{ draftTest.text }}
          </div>
        </div>
        <p
          v-if="formError"
          class="ms-alert"
          role="alert"
          data-testid="model-form-error"
        >
          {{ formError }}
        </p>
      </div>
      <template #footer>
        <el-button @click="showForm = false">
          {{ t("common.cancel") }}
        </el-button>
        <el-button
          type="primary"
          :loading="addBusy"
          data-testid="model-save"
          @click="submit"
        >
          {{ t("common.save") }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped src="./model-settings.css"></style>
