<script setup lang="ts">
// 开发者门户（V5）：四 tab——快速开始（JS/Python/Go SDK 示例 + /docs 链接）、
// Webhook 管理（订阅 CRUD/测试/投递记录）、用量统计（24h 按小时分桶调用图 +
// 端点分布）、集成（IntegrationsPanel）。owner/admin/editor（routeGuard 兜底）。
// P1-5：数据加载/写操作在 ./useDeveloperView。
import { Document, Promotion, TrendCharts, Setting, Plus, Delete } from "@element-plus/icons-vue";
import UsageChart from "@/components/UsageChart.vue";
import IntegrationsPanel from "@/components/developer/IntegrationsPanel.vue";
import { EVENTS, useDeveloperView } from "./useDeveloperView";

const {
  t, tab, loading, webhooks, deliveries, logs, createOpen, whName, whUrl, whSecret,
  whEvents, creating, error, actionError, submitCreate, toggleWebhook, removeWebhook,
  runTest, fmtTime, hourBuckets, totalCalls, avgLatency, byEndpoint,
} = useDeveloperView();
</script>

<template>
  <div class="dev-page">
    <p
      v-if="actionError"
      class="err-text"
      role="alert"
    >
      {{ actionError }}
    </p>
    <el-tabs
      v-model="tab"
      class="dev-tabs"
    >
      <el-tab-pane
        name="quickstart"
      >
        <template #label>
          <span class="tab-label"><el-icon :size="13"><Document /></el-icon> {{ t("page.developer.s0") }}</span>
        </template>

        <!-- 快速开始 -->
        <div class="card">
          <h2 class="card-title">
            {{ t("page.developer.s4") }}
          </h2>
          <p class="card-desc">
            {{ t("page.developer.s5") }}
            <a
              href="/docs"
              target="_blank"
              class="docs-link"
            >{{ t("page.developer.s6") }}</a>
          </p>
          <div class="body">
            <div class="snippet">
              <p class="snippet-label">
                JavaScript
              </p>
              <pre class="code">{{
                `import { KnowledgeAI } from "kai-sdk.mjs";

const kai = new KnowledgeAI({ apiKey: "kai_sk_...", baseUrl: "http://localhost:3000" });
const { kbs } = await kai.listKnowledgeBases();
await kai.ask(kbs[0].id, "${t("page.developer.s71")}", {
  onToken: (text) => process.stdout.write(text),
});`
              }}</pre>
            </div>
            <div class="snippet">
              <p class="snippet-label">
                Python
              </p>
              <pre class="code">{{
                `from kai_sdk import KnowledgeAI

kai = KnowledgeAI(api_key="kai_sk_...", base_url="http://localhost:3000")
print(kai.list_knowledge_bases())
done = kai.ask("kb_xxx", "${t("page.developer.s71")}", on_token=lambda t: print(t, end=""))`
              }}</pre>
            </div>
            <div class="snippet">
              <p class="snippet-label">
                Go
              </p>
              <pre class="code">{{
                `client := kai.New("kai_sk_...", "http://localhost:3000")
kbs, _ := client.ListKnowledgeBases(ctx)
done, _ := client.Ask(ctx, "kb_xxx", "${t("page.developer.s71")}", nil)`
              }}</pre>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane name="webhooks">
        <template #label>
          <span class="tab-label"><el-icon :size="13"><Promotion /></el-icon> {{ t("page.developer.s1") }}</span>
        </template>

        <!-- Webhook 管理 -->
        <div class="card">
          <div class="card-head">
            <div>
              <h2 class="card-title">
                {{ t("page.developer.s7") }}
              </h2>
              <p class="card-desc">
                {{ t("page.developer.s8") }}
              </p>
            </div>
            <el-button
              size="small"
              :icon="Plus"
              @click="createOpen = true"
            >
              {{ t("page.developer.s9") }}
            </el-button>
          </div>
          <div class="body">
            <div
              v-if="loading"
              class="sk"
            />
            <p
              v-else-if="webhooks.length === 0"
              class="hint"
            >
              {{ t("page.developer.s19") }}
            </p>
            <table
              v-else
              class="tbl"
            >
              <thead>
                <tr>
                  <th>{{ t("page.developer.s11") }}</th>
                  <th>{{ t("page.developer.s12") }}</th>
                  <th>{{ t("page.developer.s15") }}</th>
                  <th>{{ t("page.developer.s20") }}</th>
                  <th class="right">
                    {{ t("page.developer.s21") }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="sub in webhooks"
                  :key="sub.id"
                >
                  <td>
                    <div class="w-name">
                      {{ sub.name }}
                    </div>
                    <div class="w-id">
                      {{ sub.id }}
                    </div>
                  </td>
                  <td class="w-url">
                    {{ sub.url }}
                  </td>
                  <td>
                    <div class="ev-list">
                      <span
                        v-for="ev in sub.events"
                        :key="ev"
                        class="badge outline mono"
                      >{{ ev }}</span>
                    </div>
                  </td>
                  <td>
                    <span
                      v-if="sub.failures > 0"
                      class="badge bad"
                    >{{ t("page.developer.s22") }} {{ sub.failures }}{{ sub.lastError ? ` · ${sub.lastError}` : "" }}</span>
                    <span
                      v-else-if="sub.active"
                      class="badge ok"
                    >{{ t("page.developer.s23") }}</span>
                    <span
                      v-else
                      class="badge muted"
                    >{{ t("page.developer.s24") }}</span>
                  </td>
                  <td class="right ops">
                    <el-switch
                      :model-value="sub.active"
                      @change="() => toggleWebhook(sub)"
                    />
                    <el-button
                      size="small"
                      :icon="Promotion"
                      :title="t('page.developer.s28')"
                      @click="runTest(sub.id)"
                    />
                    <el-button
                      size="small"
                      text
                      type="danger"
                      :icon="Delete"
                      @click="removeWebhook(sub.id)"
                    />
                  </td>
                </tr>
              </tbody>
            </table>
            <div
              v-if="deliveries.length > 0"
            >
              <p class="sub-title">
                {{ t("page.developer.s29") }}
              </p>
              <table class="tbl">
                <thead>
                  <tr>
                    <th>{{ t("page.developer.s30") }}</th>
                    <th>{{ t("page.developer.s31") }}</th>
                    <th>{{ t("page.developer.s32") }}</th>
                    <th>{{ t("page.developer.s33") }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="d in deliveries.slice(0, 15)"
                    :key="d.id"
                  >
                    <td class="mono-cell">
                      {{ d.event }}
                    </td>
                    <td>
                      <span
                        v-if="d.status === 'dead'"
                        class="badge bad"
                      >{{ t("page.developer.s22") }}</span>
                      <span
                        v-else-if="d.status === 'error'"
                        class="badge bad"
                      >{{ d.detail ?? "error" }}</span>
                      <span
                        v-else
                        class="badge ok"
                      >{{ d.status }}</span>
                    </td>
                    <td class="hint">
                      {{ fmtTime(d.ts) }}
                    </td>
                    <td class="hint">
                      {{ d.latencyMs }}ms
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane name="usage">
        <template #label>
          <span class="tab-label"><el-icon :size="13"><TrendCharts /></el-icon> {{ t("page.developer.s2") }}</span>
        </template>

        <!-- 用量统计 -->
        <div class="usage-cards">
          <div class="card">
            <p class="hint">
              {{ t("page.developer.s34") }}
            </p>
            <p class="usage-val">
              {{ totalCalls }}
            </p>
          </div>
          <div class="card">
            <p class="hint">
              {{ t("page.developer.s35") }}
            </p>
            <p class="usage-val">
              {{ webhooks.length }}
            </p>
          </div>
          <div class="card">
            <p class="hint">
              {{ t("page.developer.s36") }}
            </p>
            <p class="usage-val">
              {{ avgLatency }}ms
            </p>
          </div>
          <div class="card">
            <p class="hint">
              {{ t("page.developer.s37") }}
            </p>
            <p class="usage-val">
              {{ logs.length > 0 ? new Date(logs[0].ts).toLocaleDateString() : "-" }}
            </p>
          </div>
        </div>
        <div class="card">
          <h2 class="card-title">
            {{ t("page.developer.s38") }}
          </h2>
          <p class="card-desc">
            {{ t("page.developer.s39") }}
          </p>
          <UsageChart
            :data="hourBuckets.data"
            :labels="hourBuckets.labels"
          />
        </div>
        <div class="card">
          <h2 class="card-title">
            {{ t("page.developer.s40") }}
          </h2>
          <table class="tbl">
            <thead>
              <tr>
                <th>{{ t("page.developer.s41") }}</th>
                <th class="right">
                  {{ t("page.developer.s42") }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="[endpoint, count] in byEndpoint"
                :key="endpoint"
              >
                <td class="mono-cell">
                  {{ endpoint }}
                </td>
                <td class="right num">
                  {{ count }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </el-tab-pane>

      <el-tab-pane name="integrations">
        <template #label>
          <span class="tab-label"><el-icon :size="13"><Setting /></el-icon> {{ t("page.developer.s3") }}</span>
        </template>
        <IntegrationsPanel />
      </el-tab-pane>
    </el-tabs>

    <!-- 新建 Webhook 对话框 -->
    <el-dialog
      v-model="createOpen"
      :title="t('page.developer.s9')"
      width="440px"
    >
      <p class="dialog-desc">
        {{ t("page.developer.s10") }}
      </p>
      <div class="dialog-form">
        <label class="lbl">{{ t("page.developer.s11") }}</label>
        <el-input
          v-model="whName"
          :placeholder="t('page.developer.s72')"
        />
        <label class="lbl">{{ t("page.developer.s12") }}</label>
        <el-input
          v-model="whUrl"
          placeholder="https://example.com/webhooks/kai"
        />
        <label class="lbl">{{ t("page.developer.s13") }}</label>
        <el-input
          v-model="whSecret"
          :placeholder="t('page.developer.s14')"
        />
        <label class="lbl">{{ t("page.developer.s15") }}</label>
        <div class="ev-checks">
          <label
            v-for="ev in EVENTS"
            :key="ev"
            class="ev-check"
          >
            <input
              type="checkbox"
              :checked="whEvents.includes(ev)"
              @change="(e: Event) => {
                const checked = (e.target as HTMLInputElement).checked;
                whEvents = checked ? [...whEvents, ev] : whEvents.filter((x) => x !== ev);
              }"
            >
            <code class="mono">{{ ev }}</code>
          </label>
        </div>
        <p
          v-if="error"
          class="err-text"
        >
          {{ error }}
        </p>
      </div>
      <template #footer>
        <el-button @click="createOpen = false">
          {{ t("page.developer.s16") }}
        </el-button>
        <el-button
          type="primary"
          :loading="creating"
          @click="submitCreate"
        >
          {{ creating ? t("page.developer.s17") : t("page.developer.s18") }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped src="../styles/developer-view.css"></style>
