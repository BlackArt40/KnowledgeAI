<script setup lang="ts">
// 单个端点参考卡片（Stripe 风格左右分栏）：左侧说明、scope/鉴权标签、参数表与状态码，
// 右侧深色粘性代码面板（语言切换 + 一键复制请求示例与响应示例）。
import { computed, onBeforeUnmount, ref, type Ref } from "vue";
import { Link, Check } from "@element-plus/icons-vue";
import { useTranslation } from "i18next-vue";
import { buildCodeSample, type EndpointDoc, type SampleLang } from "@/lib/domain/openapi-doc";

const props = defineProps<{
  ep: EndpointDoc;
  lang: SampleLang;
  apiKey: string;
  baseUrl: string;
}>();

const emit = defineEmits<{
  "update:lang": [value: SampleLang];
}>();

const { t } = useTranslation();

const LANG_TABS: { id: SampleLang; label: string }[] = [
  { id: "curl", label: "cURL" },
  { id: "javascript", label: "JavaScript" },
  { id: "python", label: "Python" },
];

const codeSample = computed(() =>
  buildCodeSample(props.ep, props.lang, props.baseUrl, props.apiKey, props.ep.bodyExample)
);

const pathSegments = computed(() =>
  props.ep.path
    .split(/(\{[^}]+\})/g)
    .filter(Boolean)
    .map((part) => ({ text: part, isParam: part.startsWith("{") && part.endsWith("}") }))
);

const paramSections = computed(() => {
  const out: { key: string; title: string; rows: EndpointDoc["bodyParams"] }[] = [];
  if (props.ep.pathParams.length) {
    out.push({ key: "path", title: t("page.docs.pathParams"), rows: props.ep.pathParams });
  }
  if (props.ep.bodyParams.length) {
    out.push({ key: "body", title: t("page.docs.bodyParams"), rows: props.ep.bodyParams });
  }
  return out;
});

function statusClass(code: string): string {
  if (code.startsWith("2")) return "s-ok";
  if (code.startsWith("4")) return "s-warn";
  if (code.startsWith("5")) return "s-err";
  return "";
}

const codeCopied = ref(false);
const respCopied = ref(false);
const linkCopied = ref(false);
const timers: ReturnType<typeof setTimeout>[] = [];

function flash(flag: Ref<boolean>) {
  flag.value = true;
  timers.push(setTimeout(() => (flag.value = false), 1800));
}

async function writeClipboard(text: string, flag: Ref<boolean>) {
  try {
    await navigator.clipboard.writeText(text);
    flash(flag);
  } catch {
    /* clipboard denied */
  }
}

function copyLink() {
  const url = `${window.location.origin}${window.location.pathname}#${props.ep.id}`;
  void writeClipboard(url, linkCopied);
}

function copyCode() {
  void writeClipboard(codeSample.value, codeCopied);
}

function copyResp() {
  void writeClipboard(props.ep.responseExample, respCopied);
}

onBeforeUnmount(() => timers.forEach(clearTimeout));
</script>

<template>
  <article
    :id="ep.id"
    class="ep-card"
  >
    <div class="ep-head">
      <div class="ep-title-line">
        <span
          class="method-pill"
          :class="`method-${ep.method.toLowerCase()}`"
        >{{ ep.method }}</span>
        <code class="ep-path"><span
          v-for="(seg, i) in pathSegments"
          :key="i"
          :class="{ 'path-param': seg.isParam }"
        >{{ seg.text }}</span></code>
      </div>
      <div class="ep-head-right">
        <span class="ep-summary">{{ ep.summary }}</span>
        <button
          type="button"
          class="icon-copy-btn"
          :title="t('page.docs.copyLink')"
          :aria-label="t('page.docs.copyLink')"
          @click="copyLink"
        >
          <el-icon :size="14">
            <component :is="linkCopied ? Check : Link" />
          </el-icon>
        </button>
      </div>
    </div>

    <div class="ep-grid">
      <div class="ep-doc">
        <p
          v-if="ep.description"
          class="ep-desc"
        >
          {{ ep.description }}
        </p>

        <div class="meta-row">
          <span
            v-if="ep.scope"
            class="meta-chip scope-chip"
          >scope: <code>{{ ep.scope }}</code></span>
          <span
            v-if="ep.sse"
            class="meta-chip sse-chip"
          >{{ t("page.docs.sseStream") }}</span>
          <span
            v-else
            class="meta-chip"
          >Bearer Auth</span>
        </div>

        <section
          v-for="sec in paramSections"
          :key="sec.key"
          class="param-section"
        >
          <h4 class="param-heading">
            {{ sec.title }}
          </h4>
          <div class="table-wrap">
            <table class="param-table">
              <thead>
                <tr>
                  <th>{{ t("page.docs.colField") }}</th>
                  <th>{{ t("page.docs.colType") }}</th>
                  <th>{{ t("page.docs.colDesc") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in sec.rows"
                  :key="row.name"
                >
                  <td class="cell-name">
                    <code>{{ row.name }}</code>
                    <span
                      class="req-tag"
                      :class="{ opt: !row.required }"
                    >{{ row.required ? t("page.docs.required") : t("page.docs.optional") }}</span>
                  </td>
                  <td class="cell-type">
                    <code>{{ row.typeLabel }}</code>
                  </td>
                  <td class="cell-desc">
                    <span>{{ row.description }}</span>
                    <div
                      v-if="row.enumValues.length"
                      class="enum-row"
                    >
                      <code
                        v-for="ev in row.enumValues"
                        :key="ev"
                        class="enum-chip"
                      >{{ ev }}</code>
                    </div>
                    <div
                      v-if="row.hasDefault"
                      class="default-line"
                    >
                      default: <code>{{ row.defaultLabel }}</code>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section
          v-if="ep.responses.length"
          class="param-section"
        >
          <h4 class="param-heading">
            {{ t("page.docs.responsesTitle") }}
          </h4>
          <ul class="resp-list">
            <li
              v-for="r in ep.responses"
              :key="r.code"
              class="resp-item"
            >
              <span
                class="status-pill"
                :class="statusClass(r.code)"
              >{{ r.code }}</span>
              <span class="resp-text">{{ r.description }}</span>
            </li>
          </ul>
        </section>
      </div>

      <div class="ep-code-col">
        <div class="code-panel">
          <div class="code-bar">
            <div
              class="lang-tabs"
              role="tablist"
              :aria-label="t('page.docs.requestSample')"
            >
              <button
                v-for="tab in LANG_TABS"
                :key="tab.id"
                type="button"
                role="tab"
                :aria-selected="lang === tab.id"
                :class="['lang-tab', { active: lang === tab.id }]"
                @click="emit('update:lang', tab.id)"
              >
                {{ tab.label }}
              </button>
            </div>
            <button
              type="button"
              class="copy-btn"
              @click="copyCode"
            >
              {{ codeCopied ? t("page.docs.copied") : t("page.docs.copy") }}
            </button>
          </div>
          <pre class="code-pre"><code>{{ codeSample }}</code></pre>

          <template v-if="ep.responseExample">
            <div class="code-bar resp-bar">
              <span class="resp-label">{{ t("page.docs.responseSample") }}</span>
              <button
                type="button"
                class="copy-btn"
                @click="copyResp"
              >
                {{ respCopied ? t("page.docs.copied") : t("page.docs.copy") }}
              </button>
            </div>
            <pre class="code-pre resp-pre"><code>{{ ep.responseExample }}</code></pre>
          </template>
        </div>
      </div>
    </div>
  </article>
</template>

<style scoped src="./endpoint-card.css"></style>
