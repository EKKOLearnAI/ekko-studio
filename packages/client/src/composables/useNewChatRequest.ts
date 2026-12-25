import { ref } from 'vue'

const newChatRequested = ref(false)

export function useNewChatRequest() {
  function requestNewChat() {
    newChatRequested.value = true
  }

  function clearNewChatRequest() {
    newChatRequested.value = false
  }

  return {
    newChatRequested,
    requestNewChat,
    clearNewChatRequest,
  }
}
