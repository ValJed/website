import { shallowRef } from 'vue'

// shared between the model and matrix components, client-side only
const mask = shallowRef(null)

export const useModelMask = () => mask
