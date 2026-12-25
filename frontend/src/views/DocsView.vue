<script setup lang="ts">
// API 参考文档页（重写自默认全量 Swagger UI）：参考 Stripe / GitHub / Scalar 的简洁结构——
// 左侧分组导航 + 即时过滤，中间端点说明与参数表，右侧深色可复制代码（cURL / JS / Python）。
// 默认原生参考视图秒开（不加载 1.4MB swagger bundle）；完整表单调试仍可通过顶栏切到 Swagger 调试台。
import { ref } from "vue";
import { Search, Menu, Close } from "@element-plus/icons-vue";
import ApiEndpointCard from "@/components/docs/ApiEndpointCard.vue";
import { useDocsView } from "./useDocsView";

const {
  t,
  parsed,
  loading,
  loadError,
  query,
  hasFilter,
  noResults,
  filteredGroups,
  totalCount,
  activeId,
  lang,
  apiKey,
  verifyState,
  verifyEmail,
  mode,
  swaggerEverMounted,
  swaggerEl,
  baseUrl,
  mobileNavOpen,
  loadDocs,
  copyText,
  scrollToSection,
  verifyKey,
} = useDocsView();

const baseCopied = ref(false);
async function copyBaseUrl() {
  if (await copyText(baseUrl)) {
    baseCopied.value = true;
    setTimeout(() => (baseCopied.value = false), 1800);
  }
}
</script>

<template>
  <div
    class="ref-docs"
    data-testid="api-reference-docs"
  >
    <header class="topbar">
      <div class="topbar-left">
        <button
          type="button"
          class="mobile-menu-btn"
          :aria-label="t('page.docs.mobileMenuBtn')"
          @click="mobileNavOpen = !mobileNavOpen"
        >
          <el-icon :size="18">
            <component :is="mobileNavOpen ? Close : Menu" />
          </el-icon>
        </button>
        <router-link
          to="/"
          class="brand"
        >
          KnowledgeAI
        </router-link>
        <span class="brand-badge">{{ t("page.docs.apiDocs") }}</span>
        <div
          class="mode-switch"
          role="tablist"
        >
          <button
            type="button"
            role="tab"
            :aria-selected="mode === 'reference'"
            :class="['mode-btn', { active: mode === 'reference' }]"
            data-testid="mode-reference"
            @click="mode = 'reference'"
          >
            {{ t("page.docs.referenceMode") }}
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="mode === 'swagger'"
            :class="['mode-btn', { active: mode === 'swagger' }]"
            data-testid="mode-swagger"
            @click="mode = 'swagger'"
          >
            {{ t("page.docs.swaggerMode") }}
          </button>
        </div>
      </div>
      <div class="topbar-right">
        <a
          class="top-link"
          href="/api/openapi.json"
          download
        >{{ t("page.docs.downloadOpenapiJson") }}</a>
        <router-link
          to="/developer"
          class="back-link"
        >
          {{ t("page.docs.backToDeveloperPortal") }}
        </router-link>
      </div>
    </header>

    <div
      v-if="mobileNavOpen"
      class="nav-mask"
      @click="mobileNavOpen = false"
    />

    <div class="layout">
      <aside
        class="sidebar"
        :class="{ open: mobileNavOpen }"
        aria-label="API navigation"
      >
        <div class="search-box">
          <el-icon
            class="search-icon"
            :size="14"
          >
            <Search />
          </el-icon>
          <input
            v-model="query"
            type="search"
            class="search-input"
            :placeholder="t('page.docs.searchEndpoints')"
          >
        </div>

        <nav class="side-nav">
          <div class="nav-group-label">
            {{ t("page.docs.guideGroupLabel") }}
          </div>
          <button
            type="button"
            :class="['nav-item', { active: activeId === 'docs-overview' && mode === 'reference' }]"
            @click="scrollToSection('docs-overview')"
          >
            {{ t("page.docs.overviewNav") }}
          </button>
          <button
            type="button"
            :class="['nav-item', { active: activeId === 'docs-errors' && mode === 'reference' }]"
            @click="scrollToSection('docs-errors')"
          >
            {{ t("page.docs.errorsNav") }}
          </button>

          <template
            v-for="g in filteredGroups"
            :key="g.tag"
          >
            <div class="nav-group-label with-count">
              <span>{{ g.tag }}</span>
              <span class="nav-count">{{ g.endpoints.length }}</span>
            </div>
            <button
              v-for="ep in g.endpoints"
              :key="ep.id"
              type="button"
              :class="['nav-item', 'ep-nav-item', { active: activeId === ep.id && mode === 'reference' }]"
              @click="scrollToSection(ep.id)"
            >
              <span
                class="mini-method"
                :class="`m-${ep.method.toLowerCase()}`"
              >{{ ep.method }}</span>
              <span class="nav-ep-label">{{ ep.summary || ep.path }}</span>
            </button>
          </template>
        </nav>
      </aside>

      <main class="content">
        <template v-if="mode === 'reference'">
          <section
            id="docs-overview"
            class="overview"
          >
            <div class="overview-head">
              <div>
                <div class="h1-row">
                  <h1 class="h1">
                    {{ t("page.docs.apiReference") }}
                  </h1>
                  <span
                    v-if="parsed?.version"
                    class="version-pill"
                  >{{ parsed.version }}</span>
                  <span
                    v-if="parsed?.oasVersion"
                    class="oas-pill"
                  >OpenAPI {{ parsed.oasVersion }}</span>
                </div>
                <p class="subtitle">
                  {{ t("page.docs.overviewSubtitle") }}
                </p>
              </div>
              <div class="count-pill">
                {{ t("page.docs.groupCount", { count: totalCount }) }}
              </div>
            </div>

            <div class="quickstart-card">
              <div class="qs-grid">
                <div class="qs-item">
                  <div class="qs-label">
                    Base URL
                  </div>
                  <div class="qs-value-row">
                    <code class="url-code">{{ baseUrl }}</code>
                    <button
                      type="button"
                      class="light-btn"
                      @click="copyBaseUrl"
                    >
                      {{ baseCopied ? t("page.docs.copied") : t("page.docs.copy") }}
                    </button>
                  </div>
                  <p class="qs-hint">
                    {{ t("page.docs.baseUrlHint") }}
                  </p>
                </div>
                <div class="qs-item">
                  <div class="qs-label">
                    Authorization: Bearer &amp; Scopes
                  </div>
                  <div class="scope-chips">
                    <code class="scope-chip">kb:read</code>
                    <code class="scope-chip">kb:write</code>
                    <code class="scope-chip">chat:read</code>
                    <code class="scope-chip">agent:run</code>
                    <code class="scope-chip">webhooks:write</code>
                  </div>
                  <p class="qs-hint">
                    {{ t("page.docs.sessionHint") }}
                  </p>
                </div>
              </div>

              <div class="key-row">
                <input
                  v-model="apiKey"
                  type="password"
                  class="key-input"
                  autocomplete="off"
                  spellcheck="false"
                  :placeholder="t('page.docs.apiKeyPlaceholder')"
                >
                <button
                  type="button"
                  class="primary-btn"
                  :disabled="!apiKey.trim() || verifyState === 'loading'"
                  @click="verifyKey"
                >
                  {{ verifyState === "loading" ? t("page.docs.verifying") : t("page.docs.verifyKey") }}
                </button>
                <router-link
                  to="/api-keys"
                  class="keys-link"
                >{{ t("page.docs.manageKeysLink") }}</router-link>
              </div>
              <p class="auth-hint">
                {{ t("page.docs.authHint") }}
              </p>
              <p
                v-if="verifyState === 'ok' || verifyState === 'fail'"
                class="verify-result"
                :class="verifyState"
                role="status"
              >
                <template v-if="verifyState === 'ok'">
                  {{ t("page.docs.keyValid")
                  }}<template v-if="verifyEmail">
                    · {{ verifyEmail }}
                  </template>
                </template>
                <template v-else>
                  {{ t("page.docs.keyInvalid") }}
                </template>
              </p>
            </div>
          </section>

          <div
            v-if="loading"
            class="state-box"
            role="status"
          >
            {{ t("page.docs.loadingSpec") }}
          </div>
          <div
            v-else-if="loadError"
            class="state-box error-box"
            role="alert"
          >
            <span>{{ t("page.docs.loadSpecFailed") }}</span>
            <button
              type="button"
              class="light-btn"
              @click="loadDocs"
            >
              {{ t("page.docs.retryBtn") }}
            </button>
          </div>

          <template v-else-if="parsed">
            <section
              id="docs-errors"
              class="errors-card"
            >
              <div class="errors-head">
                <h2 class="section-h2">
                  {{ t("page.docs.errorSectionTitle") }}
                </h2>
                <p class="errors-hint">
                  {{ t("page.docs.errorSectionHint") }}
                </p>
              </div>
              <div class="errors-grid">
                <div
                  v-for="r in parsed.errorRows"
                  :key="r.code"
                  class="error-chip-row"
                >
                  <span
                    class="err-code"
                    :class="{ rate: r.code === '429' }"
                  >{{ r.code }}</span>
                  <span class="err-desc">{{ r.description }}</span>
                </div>
              </div>
            </section>

            <div
              v-if="noResults"
              class="state-box"
            >
              <span>{{ t("page.docs.emptySearch") }}</span>
              <button
                type="button"
                class="light-btn"
                @click="query = ''"
              >
                {{ t("page.docs.clearSearch") }}
              </button>
            </div>

            <section
              v-for="g in filteredGroups"
              :key="g.tag"
              class="api-group"
            >
              <div class="group-head">
                <h2 class="group-title">
                  {{ g.tag }}
                </h2>
                <p
                  v-if="g.description && !hasFilter"
                  class="group-desc"
                >
                  {{ g.description }}
                </p>
              </div>
              <ApiEndpointCard
                v-for="ep in g.endpoints"
                :key="ep.id"
                :ep="ep"
                :lang="lang"
                :api-key="apiKey"
                :base-url="baseUrl"
                @update:lang="lang = $event"
              />
            </section>
          </template>
        </template>

        <section
          v-show="mode === 'swagger'"
          class="swagger-panel"
          aria-label="Swagger UI"
        >
          <p class="swagger-note">
            {{ t("page.docs.swaggerPanelNote") }}
          </p>
          <div
            v-if="swaggerEverMounted"
            id="kai-swagger-ui"
            ref="swaggerEl"
            class="swagger-box"
            role="region"
            :aria-label="t('page.docs.interactiveOpenapiDocumentationThird')"
          />
        </section>
      </main>
    </div>
  </div>
</template>

<style scoped src="./docs-view.css"></style>
