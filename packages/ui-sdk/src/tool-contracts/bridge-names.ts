/**
 * Canonical names of the chat-UI bridge tools, kept separate from the full Zod
 * input/payload schemas so browser modules that only match tool names do not
 * pull in every bridge contract schema.
 */
export const ASK_USER_TOOL_NAME = "ask_user";
export const ASK_USER_LIST_TOOL_NAME = "ask_user_list";
export const ASK_USER_RANK_TOOL_NAME = "ask_user_rank";
export const ASK_USER_FORM_TOOL_NAME = "ask_user_form";
export const GET_CURRENT_LOCATION_TOOL_NAME = "get_current_location";
export const REQUEST_IMAGE_MASK_TOOL_NAME = "request_image_mask";
export const REQUEST_IMAGE_MARKUP_TOOL_NAME = "request_image_markup";
export const QUERY_ACTIVITY_TOOL_NAME = "query_activity";
export const TURN_TEMP_TOOL_NAME = "turn_temp";
export const SHOW_BLOCK_TOOL_NAME = "show_block";
