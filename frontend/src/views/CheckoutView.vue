<script setup lang="ts">
// 收银台（V4）：?plan= 深链接、订单
// 摘要、支付方式（微信/支付宝/卡）、模拟支付（POST checkout → sleep →
// POST checkout/{id}）、处理中/成功/免支付四态。网关与 Next 完全同契约。
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useTranslation } from "i18next-vue";
import { ArrowLeft, ChatDotRound, Wallet, CreditCard, Check, MagicStick, Postcard, CircleCheck } from "@element-plus/icons-vue";
import { getPlan, PLANS } from "@kai/shared/billing/plans";
import type { PayMethod, PlanId } from "@kai/shared/billing/types";
import { checkoutOrder, payOrder } from "@/api/billing";
import { refreshWorkspaces } from "@/lib/domain/workspace-store";

const { t } = useTranslation();
const route = useRoute();
const router = useRouter();

const planId = ref<PlanId>("pro");
const method = ref<PayMethod>("wechat");
const phase = ref<"form" | "processing" | "success">("form");
const error = ref<string | null>(null);

onMounted(() => {
  const q = route.query.plan;
  if (typeof q === "string" && PLANS.some((p) => p.id === q)) planId.value = q as PlanId;
});

const plan = computed(() => getPlan(planId.value));
const noPayment = computed(() => plan.value.price === 0 || plan.value.price === null);

const METHODS: { id: PayMethod; labelKey: string; hintKey: string; icon: object; tint: string }[] = [
  { id: "wechat", labelKey: "page.checkout.wechatPay", hintKey: "page.checkout.scanToPay", icon: ChatDotRound, tint: "wechat" },
  { id: "alipay", labelKey: "page.checkout.alipay", hintKey: "page.checkout.card", icon: Wallet, tint: "alipay" },
  { id: "card", labelKey: "page.checkout.creditCard", hintKey: "page.checkout.creditCardh", icon: CreditCard, tint: "card" },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function confirm() {
  error.value = null;
  phase.value = "processing";
  try {
    const r1 = await checkoutOrder(planId.value, method.value);
    await sleep(2600); // 模拟扫码/网关确认等待
    const res = await payOrder(r1.order.id);
    if (!res.success) throw new Error("pay failed");
    phase.value = "success";
    // 升级已写进后端（workspace.plan）：同步侧栏/工作台的套餐展示，升级引导随即消失
    void refreshWorkspaces();
  } catch {
    error.value = t("page.checkout.paymentFailedPleaseRetry");
    phase.value = "form";
  }
}

const processingLabel = () =>
  method.value === "wechat" ? t("page.checkout.wechat") : method.value === "alipay" ? t("page.checkout.alipay") : t("page.checkout.creditCard");
</script>

<template>
  <div class="checkout-page">
    <router-link
      to="/billing"
      class="back"
    >
      <el-icon :size="12">
        <ArrowLeft />
      </el-icon>
      {{ t("page.checkout.backToBilling") }}
    </router-link>

    <div class="panel">
      <!-- 订单摘要 -->
      <div class="head-row">
        <h2>{{ t("page.checkout.orderSummary") }}</h2>
        <span class="plan-badge">{{ plan.name }}</span>
      </div>
      <div class="summary">
        <div>
          <p class="s-name">
            {{ plan.name }}
          </p>
          <p class="s-feat">
            {{ plan.features[0] }}
          </p>
        </div>
        <div class="s-price">
          <p class="price">
            {{ plan.price === null ? t("page.checkout.custom") : plan.price === 0 ? t("page.checkout.free") : `¥${plan.price}` }}
          </p>
          <p class="period">
            /{{ plan.period }}
          </p>
        </div>
      </div>

      <!-- 成功态 -->
      <div
        v-if="phase === 'success'"
        class="state"
      >
        <span class="state-ava success">
          <el-icon :size="28">
            <Check />
          </el-icon>
        </span>
        <h3>{{ t("page.checkout.paymentSuccessful") }}</h3>
        <p class="state-desc">
          {{ t("page.checkout.upgradedTo") }} <b>{{ plan.name }}</b>{{ t("page.checkout.yourSubscriptionIsActiveImmediately") }}
        </p>
        <el-button
          type="primary"
          :icon="MagicStick"
          @click="router.push('/billing')"
        >
          {{ t("page.checkout.viewInvoices") }}
        </el-button>
      </div>

      <!-- 免支付（免费版 / 企业定制） -->
      <div
        v-else-if="noPayment"
        class="state"
      >
        <span class="state-ava plain">
          <el-icon :size="24">
            <MagicStick />
          </el-icon>
        </span>
        <h3>{{ plan.price === 0 ? t("page.checkout.freePlanNeedsNoPayment") : t("page.checkout.enterpriseCustomQuote") }}</h3>
        <p class="state-desc">
          {{ plan.price === 0 ? t("page.checkout.switchingToFreeTakesEffectAt") : t("page.checkout.contactTheSalesTeamForA") }}
        </p>
        <el-button
          type="primary"
          @click="router.push('/billing')"
        >
          {{ t("page.checkout.backToBilling") }}
        </el-button>
      </div>

      <!-- 处理中 -->
      <div
        v-else-if="phase === 'processing'"
        class="state"
      >
        <div class="qr-box">
          <el-icon
            :size="72"
            class="qr-ico"
          >
            <Postcard />
          </el-icon>
          <span class="qr-tag">{{ t("page.checkout.demoQr") }}</span>
        </div>
        <p class="state-title">
          <el-icon
            :size="14"
            class="is-loading"
          >
            <Loading />
          </el-icon>
          {{ t("page.checkout.waitingForConfirmation", { method: processingLabel() }) }}
        </p>
        <p class="state-desc">
          {{ t("page.checkout.dueCompleteThePaymentOnYour", { amount: plan.price ?? 0 }) }}
        </p>
      </div>

      <!-- 表单 -->
      <template v-else>
        <p class="pm-title">
          {{ t("page.checkout.selectPaymentMethod") }}
        </p>
        <div class="methods">
          <button
            v-for="m in METHODS"
            :key="m.id"
            type="button"
            class="method"
            :class="{ on: method === m.id }"
            @click="method = m.id"
          >
            <span
              class="m-ava"
              :class="m.tint"
            >
              <el-icon :size="16">
                <component :is="m.icon" />
              </el-icon>
            </span>
            <span class="m-main">
              <span class="m-label">{{ t(m.labelKey) }}</span>
              <span class="m-hint">{{ m.id === "card" ? "Visa / Mastercard" : t(m.hintKey) }}</span>
            </span>
            <span
              class="m-radio"
              :class="{ on: method === m.id }"
            >
              <el-icon
                v-if="method === m.id"
                :size="9"
              >
                <Check />
              </el-icon>
            </span>
          </button>
        </div>
        <p
          v-if="error"
          class="pay-error"
        >
          {{ error }}
        </p>
        <el-button
          type="primary"
          size="large"
          class="pay-btn"
          :icon="CircleCheck"
          @click="confirm"
        >
          {{ t("page.checkout.confirmPayment", { price: plan.price ?? 0 }) }}
        </el-button>
        <p class="terms">
          {{ t("page.checkout.byPayingYouAgreeToThe") }}
          <router-link
            to="/terms"
            class="terms-link"
          >
            {{ t("page.checkout.termsOfService") }}
          </router-link>
          · {{ t("page.checkout.secureAndEncrypted") }}
        </p>
      </template>
    </div>
  </div>
</template>

<style scoped src="../styles/checkout-view.css"></style>
