<script setup lang="ts">
// 输入区：联网开关、图片附件、语音输入、发送/停止。文件选择与语音状态由
// 父视图持有，本组件只负责交互事件与 textarea 展示（含 STT 中间转写）。
import { computed, ref } from "vue";
import { useTranslation } from "i18next-vue";
import { Compass, Microphone, Picture, Promotion, VideoPause } from "@element-plus/icons-vue";

interface Attachment {
  mime: string;
  data: string;
  name: string;
}

const props = defineProps<{
  modelValue: string;
  sending: boolean;
  webSearch: boolean;
  attachments: Attachment[];
  sttSupported: boolean;
  sttListening: boolean;
  sttInterim: string;
  placeholder: string;
  sendDisabled: boolean;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: string];
  "update:web-search": [value: boolean];
  send: [];
  stop: [];
  attach: [files: FileList];
  "remove-attachment": [index: number];
  "toggle-stt": [];
  keydown: [event: KeyboardEvent];
}>();

const { t } = useTranslation();
const fileInput = ref<HTMLInputElement | null>(null);
const textarea = ref<HTMLTextAreaElement | null>(null);

const displayValue = computed(() =>
  props.sttListening
    ? (props.modelValue ? `${props.modelValue} ${props.sttInterim}` : props.sttInterim)
    : props.modelValue
);

function onInput(event: Event) {
  emit("update:modelValue", (event.target as HTMLTextAreaElement).value);
}

function onFileChange(event: Event) {
  const files = (event.target as HTMLInputElement).files;
  if (files && files.length > 0) emit("attach", files);
  (event.target as HTMLInputElement).value = "";
}

function onKeydown(event: KeyboardEvent) {
  emit("keydown", event);
}

defineExpose({
  focus: () => textarea.value?.focus(),
});
</script>

<template>
  <div class="composer">
    <div class="ws-row">
      <button
        type="button"
        class="ws-toggle"
        :class="{ on: webSearch }"
        :aria-pressed="webSearch"
        :title="webSearch ? t('page.chat.webSearchOnClickToDisable') : t('page.chat.enableWebSearch')"
        @click="emit('update:web-search', !webSearch)"
      >
        <el-icon :size="12">
          <Compass />
        </el-icon>
        {{ t("page.chat.webSearch") }}
      </button>
      <span
        v-if="webSearch"
        class="ws-hint"
      >{{ t("page.chat.eachQuestionAlsoSearchesTheWeb") }}</span>
    </div>
    <div
      v-if="attachments.length > 0"
      class="attach-row"
    >
      <div
        v-for="(img, i) in attachments"
        :key="i"
        class="attach"
      >
        <img
          :src="`data:${img.mime};base64,${img.data}`"
          :alt="img.name"
        >
        <button
          type="button"
          class="attach-x"
          :aria-label="t('page.chat.removeImage')"
          @click="emit('remove-attachment', i)"
        >
          ×
        </button>
      </div>
    </div>
    <div class="input-box">
      <input
        ref="fileInput"
        type="file"
        accept="image/*"
        multiple
        class="file-hidden"
        @change="onFileChange"
      >
      <button
        type="button"
        class="icon-btn"
        :aria-label="t('page.chat.addImage')"
        :title="t('page.chat.addImage')"
        @click="fileInput?.click()"
      >
        <el-icon :size="14">
          <Picture />
        </el-icon>
      </button>
      <button
        v-if="sttSupported"
        type="button"
        class="icon-btn"
        :class="{ listening: sttListening }"
        :aria-label="sttListening ? t('page.chat.stopVoiceInput') : t('page.chat.voiceInput')"
        :title="sttListening ? t('page.chat.stopVoiceInput') : t('page.chat.voiceInput')"
        @click="emit('toggle-stt')"
      >
        <el-icon :size="14">
          <Microphone />
        </el-icon>
      </button>
      <textarea
        ref="textarea"
        rows="1"
        class="ask-input"
        :value="displayValue"
        :placeholder="placeholder"
        :aria-label="placeholder"
        @keydown="onKeydown"
        @input="onInput"
      />
      <button
        v-if="sending"
        type="button"
        class="send-btn stop"
        :aria-label="t('page.chat.stop')"
        @click="emit('stop')"
      >
        <el-icon :size="14">
          <VideoPause />
        </el-icon>
      </button>
      <button
        v-else
        type="button"
        class="send-btn"
        :disabled="sendDisabled"
        :aria-label="t('page.chat.send')"
        @click="emit('send')"
      >
        <el-icon :size="14">
          <Promotion />
        </el-icon>
      </button>
    </div>
  </div>
</template>
