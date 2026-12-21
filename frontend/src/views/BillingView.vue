<script setup lang="ts">
// 订阅计费（V4）：当前套餐卡（状态/
// 周期/席位/支付方式/cancelAtPeriodEnd）、取消|恢复|升级、套餐对比表
// （PLANS+COMPARISON 单源 @kai/shared/billing/plans）、账单列表 + CSV 导出。
import { onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import { useTranslation } from "i18next-vue";
import { CreditCard, Download, RefreshRight, MagicStick, Star, Coin } from "@element-plus/icons-vue";
import { COMPARISON } from "@kai/shared/billing/plans";
import { METHOD_LABEL, STATUS_LABEL, type Invoice, type Plan } from "@kai/shared/billing/types";
import { cancelResume, fetchBilling, type BillingData } from "@/api/billing";
import { errorMessage } from "@/api/client";
import { refreshWorkspaces } from "@/lib/domain/workspace-store";

const { t } = useTranslation();
const router = useRouter();

const data = ref<BillingData | null>(null);
const loading = ref(true);
const canceling = ref(false);
/** 写操作失败提示（P1-4：取消/恢复订阅失败不再静默） */
const actionError = ref<string | null>(null);

async function fetchAll() {
  try {
    data.value = await fetchBilling();
  } catch {
    /* 渲染层由 data null 走加载失败态 */
  }
  loading.value = false;
}

onMounted(() => {
  void fetchAll();
  // 套餐可能在其他标签页/设备上变过：进页面对齐一次后端权威值
  void refreshWorkspaces();
});

async function toggleCancel(action: "cancel" | "resume") {
  canceling.value = true;
  actionError.value = null;
  try {
    await cancelResume(action);
    await fetchAll();
    void refreshWorkspaces();
  } catch (e) {
    actionError.value = errorMessage(e, t("common.requestFailed"));
  } finally {
    canceling.value = false;
  }
}

function downloadInvoices() {
  if (!data.value) return;
  const rows = [
    [t("page.billing.invoice"), t("page.billing.date"), t("page.billing.amount"), t("page.billing.plan"), t("page.billing.status"), t("page.billing.paymentMethod")],
  ];
  data.value.invoices.forEach((i: Invoice) =>
    rows.push([i.id, new Date(i.date).toLocaleDateString("zh-CN"), String(i.amount), i.plan, i.status, METHOD_LABEL[i.method]])
  );
  const csv = "\uFEFF" + rows.map((r) => r.join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "invoices.csv";
  a.click();
  URL.revokeObjectURL(a.href);
}

function isPlan(p: Plan | undefined): p is Plan {
  return !!p;
}
const currentPlan = (): Plan | undefined => {
  const s = data.value?.subscription;
  return s ? data.value?.plans.find((p) => p.id === s.plan) : undefined;
};
</script>

<template>
  <div class="billing-page">
    <p
      v-if="actionError"
      class="action-error"
      role="alert"
    >
      {{ actionError }}
    </p>
    <template v-if="loading || !data">
      <el-skeleton
        class="sk"
        animated
      >
        <template #template>
          <el-skeleton-item
            variant="rect"
            style="height: 112px; border-radius: var(--radius-lg)"
          />
          <el-skeleton-item
            variant="rect"
            style="height: 320px; border-radius: var(--radius-lg); margin-top: 16px"
          />
        </template>
      </el-skeleton>
    </template>

    <template v-else>
      <!-- 当前套餐 -->
      <div class="plan-card">
        <div class="plan-grad" />
        <div class="plan-body">
          <div class="plan-id">
            <span class="plan-ava">
              <el-icon :size="18">
                <Star />
              </el-icon>
            </span>
            <div>
              <div class="plan-name-row">
                <h2>{{ currentPlan()?.name }}</h2>
                <span
                  class="badge"
                  :class="data.subscription.status === 'active' ? 'ok' : 'warn'"
                >{{ STATUS_LABEL[data.subscription.status] }}</span>
                <span
                  v-if="data.subscription.cancelAtPeriodEnd"
                  class="badge warn"
                >{{ t("page.billing.endsAtPeriodEnd") }}</span>
              </div>
              <p class="plan-meta">
                {{ currentPlan()?.price === null ? t("page.billing.customQuote") : `¥${currentPlan()?.price}/${currentPlan()?.period}` }} ·
                {{ t("page.billing.seats", { count: data.subscription.seats }) }} ·
                {{ t("page.billing.paymentMethod") }} {{ data.subscription.paymentMethod ? METHOD_LABEL[data.subscription.paymentMethod.type] : "—" }}
              </p>
              <p class="plan-period">
                {{ t("page.billing.currentPeriod") }}{{ new Date(data.subscription.periodStart).toLocaleDateString("zh-CN") }} ~
                {{ new Date(data.subscription.periodEnd).toLocaleDateString("zh-CN") }}
              </p>
            </div>
          </div>
          <div class="plan-actions">
            <el-button
              v-if="data.subscription.status === 'canceled'"
              type="primary"
              :loading="canceling"
              :icon="RefreshRight"
              @click="toggleCancel('resume')"
            >
              {{ t("page.billing.resumeSubscription") }}
            </el-button>
            <el-button
              v-else-if="data.subscription.plan !== 'enterprise'"
              type="primary"
              :icon="MagicStick"
              @click="router.push('/checkout?plan=enterprise')"
            >
              {{ t("page.billing.upgradeToEnterprise") }}
            </el-button>
            <el-button
              v-if="data.subscription.status !== 'canceled' && data.subscription.plan !== 'free'"
              :loading="canceling"
              @click="toggleCancel('cancel')"
            >
              {{ t("page.billing.cancelSubscription") }}
            </el-button>
          </div>
        </div>
      </div>

      <!-- 套餐对比 -->
      <div>
        <h3 class="sec-title">
          {{ t("page.billing.planComparison") }}
        </h3>
        <div class="table-wrap">
          <div class="table-scroll">
            <table class="cmp">
              <thead>
                <tr>
                  <th class="left">
                    {{ t("page.billing.features") }}
                  </th>
                  <th
                    v-for="p in data.plans"
                    :key="p.id"
                  >
                    <div
                      class="th-name"
                      :class="{ on: p.id === data.subscription.plan }"
                    >
                      {{ p.name }}
                      <span
                        v-if="p.id === data.subscription.plan"
                        class="badge mini"
                      >{{ t("page.billing.current") }}</span>
                    </div>
                    <div class="th-price">
                      {{ p.price === null ? t("page.billing.custom") : p.price === 0 ? t("page.billing.free") : `¥${p.price}/${p.period}` }}
                    </div>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in COMPARISON"
                  :key="row.label"
                >
                  <td class="left label">
                    {{ row.label }}
                  </td>
                  <td
                    v-for="(v, i) in row.values"
                    :key="i"
                    class="val"
                  >
                    <template v-if="typeof v === 'boolean'">
                      <span
                        class="bool"
                        :class="{ yes: v }"
                      >{{ v ? "✓" : "✕" }}</span>
                    </template>
                    <span v-else>{{ v }}</span>
                  </td>
                </tr>
                <tr>
                  <td />
                  <td
                    v-for="p in data.plans.filter(isPlan)"
                    :key="p.id"
                    class="val"
                  >
                    <span
                      v-if="p.id === data.subscription.plan"
                      class="cur"
                    >{{ t("page.billing.currentPlan") }}</span>
                    <el-button
                      v-else-if="p.price === null"
                      size="small"
                      @click="router.push(`/checkout?plan=${p.id}`)"
                    >
                      {{ t("page.billing.contactSales") }}
                    </el-button>
                    <el-button
                      v-else
                      size="small"
                      :type="p.highlight ? 'primary' : 'default'"
                      @click="router.push(`/checkout?plan=${p.id}`)"
                    >
                      {{ p.price === 0 ? t("page.billing.downgradeToFree") : t("page.billing.switchPlan") }}
                    </el-button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- 账单 -->
      <div class="card">
        <div class="inv-head">
          <h3 class="sec-title inline">
            <el-icon
              :size="14"
              class="inv-ico"
            >
              <CreditCard />
            </el-icon>
            {{ t("page.billing.billingHistory") }}
          </h3>
          <el-button
            size="small"
            :icon="Download"
            @click="downloadInvoices"
          >
            {{ t("page.billing.exportCsv") }}
          </el-button>
        </div>
        <div class="inv-list">
          <div
            v-for="inv in data.invoices"
            :key="inv.id"
            class="inv"
          >
            <span class="inv-ava">
              <el-icon :size="14">
                <Coin />
              </el-icon>
            </span>
            <div class="inv-main">
              <p class="inv-id">
                {{ inv.id }}
              </p>
              <p class="inv-meta">
                {{ new Date(inv.date).toLocaleDateString("zh-CN") }} · {{ METHOD_LABEL[inv.method] }}
              </p>
            </div>
            <span
              class="badge"
              :class="inv.status === 'paid' ? 'ok' : inv.status === 'pending' ? 'warn' : 'bad'"
            >
              {{ inv.status === "paid" ? t("page.billing.paid") : inv.status === "pending" ? t("page.billing.pending") : t("page.billing.refunded") }}
            </span>
            <span class="inv-amount">¥{{ inv.amount }}</span>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped src="../styles/billing-view.css"></style>
