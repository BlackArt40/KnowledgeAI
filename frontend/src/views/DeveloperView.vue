<script setup lang="ts">
// 开发者门户：四 tab——快速开始（HTTP API 示例 + /docs 链接）、
// Webhook 管理（订阅 CRUD/测试/投递记录）、用量统计（24h 按小时分桶调用图 +
// 端点分布）、集成（IntegrationsPanel）。owner/admin/editor（routeGuard 兜底）。
// 数据加载/写操作在 ./developer/useDeveloperView。
import { Document, Promotion, TrendCharts, Setting, Plus, Delete } from "@element-plus/icons-vue";
import UsageChart from "@/components/UsageChart.vue";
import IntegrationsPanel from "@/components/developer/IntegrationsPanel.vue";
import { EVENTS, useDeveloperView } from "./developer/useDeveloperView";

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
          <span class="tab-label"><el-icon :size="13"><Document /></el-icon> {{ t("page.developer.quickStart") }}</span>
        </template>

        <!-- 快速开始 -->
        <div class="card">
          <h2 class="card-title">
            {{ t("page.developer.sdkQuickStart") }}
          </h2>
          <p class="card-desc">
            {{ t("page.developer.officialSdksJavascriptPythonGoCall") }}
            <a
              href="/docs"
              target="_blank"
              class="docs-link"
            >{{ t("page.developer.openApiDocs") }}</a>
          </p>
          <div class="body">
            <div class="snippet">
              <p class="snippet-label">
                cURL
              </p>
              <pre class="code">{{
                `curl -N http://localhost:3000/api/chat \
  -H "Authorization: Bearer kai_sk_..." \
  -H "Content-Type: application/json" \
  -d '{"kbId":"kb_xxx","query":"${t("page.developer.whatFormatsAreSupported")}"}'`
              }}</pre>
            </div>
            <div class="snippet">
              <p class="snippet-label">
                JavaScript (fetch)
              </p>
              <pre class="code">{{
                `const res = await fetch("http://localhost:3000/api/chat", {
  method: "POST",
  headers: { Authorization: "Bearer kai_sk_...", "Content-Type": "application/json" },
  body: JSON.stringify({ kbId: "kb_xxx", query: "${t("page.developer.whatFormatsAreSupported")}" }),
});
console.log(await res.text());`
              }}</pre>
            </div>
            <div class="snippet">
              <p class="snippet-label">
                Python (requests)
              </p>
              <pre class="code">{{
                `import requests

resp = requests.post("http://localhost:3000/api/chat",
    headers={"Authorization": "Bearer kai_sk_..."},
    json={"kbId": "kb_xxx", "query": "${t("page.developer.whatFormatsAreSupported")}"},
    timeout=60)
print(resp.text)`
              }}</pre>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane name="webhooks">
        <template #label>
          <span class="tab-label"><el-icon :size="13"><Promotion /></el-icon> {{ t("page.developer.webhooks") }}</span>
        </template>

        <!-- Webhook 管理 -->
        <div class="card">
          <div class="card-head">
            <div>
              <h2 class="card-title">
                {{ t("page.developer.webhookSubscriptionsTab") }}
              </h2>
              <p class="card-desc">
                {{ t("page.developer.eventPushKbReadyAgentCompleted") }}
              </p>
            </div>
            <el-button
              size="small"
              :icon="Plus"
              @click="createOpen = true"
            >
              {{ t("page.developer.newSubscription") }}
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
              {{ t("page.developer.noWebhookSubscriptionsYetClickNew") }}
            </p>
            <table
              v-else
              class="tbl"
            >
              <thead>
                <tr>
                  <th>{{ t("page.developer.name") }}</th>
                  <th>{{ t("page.developer.endpointUrl") }}</th>
                  <th>{{ t("page.developer.events") }}</th>
                  <th>{{ t("page.developer.status") }}</th>
                  <th class="right">
                    {{ t("page.developer.actions") }}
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
                    >{{ t("page.developer.deliveryFailed") }} {{ sub.failures }}{{ sub.lastError ? ` · ${sub.lastError}` : "" }}</span>
                    <span
                      v-else-if="sub.active"
                      class="badge ok"
                    >{{ t("page.developer.healthy") }}</span>
                    <span
                      v-else
                      class="badge muted"
                    >{{ t("page.developer.disabled") }}</span>
                  </td>
                  <td class="right ops">
                    <el-switch
                      :model-value="sub.active"
                      @change="() => toggleWebhook(sub)"
                    />
                    <el-button
                      size="small"
                      :icon="Promotion"
                      :title="t('page.developer.sendTestEvent')"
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
                {{ t("page.developer.recentDeliveries") }}
              </p>
              <table class="tbl">
                <thead>
                  <tr>
                    <th>{{ t("page.developer.event") }}</th>
                    <th>{{ t("page.developer.result") }}</th>
                    <th>{{ t("page.developer.time") }}</th>
                    <th>{{ t("page.developer.latency") }}</th>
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
                      >{{ t("page.developer.deliveryFailed") }}</span>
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
          <span class="tab-label"><el-icon :size="13"><TrendCharts /></el-icon> {{ t("page.developer.usage") }}</span>
        </template>

        <!-- 用量统计 -->
        <div class="usage-cards">
          <div class="card">
            <p class="hint">
              {{ t("page.developer.totalCalls") }}
            </p>
            <p class="usage-val">
              {{ totalCalls }}
            </p>
          </div>
          <div class="card">
            <p class="hint">
              {{ t("page.developer.webhookSubscriptionsTitle") }}
            </p>
            <p class="usage-val">
              {{ webhooks.length }}
            </p>
          </div>
          <div class="card">
            <p class="hint">
              {{ t("page.developer.avgLatency") }}
            </p>
            <p class="usage-val">
              {{ avgLatency }}ms
            </p>
          </div>
          <div class="card">
            <p class="hint">
              {{ t("page.developer.lastCall") }}
            </p>
            <p class="usage-val">
              {{ logs.length > 0 ? new Date(logs[0].ts).toLocaleDateString() : "-" }}
            </p>
          </div>
        </div>
        <div class="card">
          <h2 class="card-title">
            {{ t("page.developer.callsInLast24h") }}
          </h2>
          <p class="card-desc">
            {{ t("page.developer.apiKeyCallsBucketedByHour") }}
          </p>
          <UsageChart
            :data="hourBuckets.data"
            :labels="hourBuckets.labels"
          />
        </div>
        <div class="card">
          <h2 class="card-title">
            {{ t("page.developer.endpointBreakdown") }}
          </h2>
          <table class="tbl">
            <thead>
              <tr>
                <th>{{ t("page.developer.endpoint") }}</th>
                <th class="right">
                  {{ t("page.developer.calls") }}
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
          <span class="tab-label"><el-icon :size="13"><Setting /></el-icon> {{ t("page.developer.integrations") }}</span>
        </template>
        <IntegrationsPanel />
      </el-tab-pane>
    </el-tabs>

    <!-- 新建 Webhook 对话框 -->
    <el-dialog
      v-model="createOpen"
      :title="t('page.developer.newSubscription')"
      width="440px"
    >
      <p class="dialog-desc">
        {{ t("page.developer.registerAnHttpsEndpointThatReceives") }}
      </p>
      <div class="dialog-form">
        <label class="lbl">{{ t("page.developer.name") }}</label>
        <el-input
          v-model="whName"
          :placeholder="t('page.developer.productionCallback')"
        />
        <label class="lbl">{{ t("page.developer.endpointUrl") }}</label>
        <el-input
          v-model="whUrl"
          placeholder="https://example.com/webhooks/kai"
        />
        <label class="lbl">{{ t("page.developer.signingSecretOptional") }}</label>
        <el-input
          v-model="whSecret"
          :placeholder="t('page.developer.emptyUnsigned')"
        />
        <label class="lbl">{{ t("page.developer.events") }}</label>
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
          {{ t("page.developer.cancel") }}
        </el-button>
        <el-button
          type="primary"
          :loading="creating"
          @click="submitCreate"
        >
          {{ creating ? t("page.developer.creating") : t("page.developer.create") }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped src="../styles/developer-view.css"></style>
