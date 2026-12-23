defmodule ChatService.Conversations.Participation do
  @moduledoc """
  The one place that decides whether a user may touch a conversation.

  A user takes part in a conversation when their own partition of the
  `conversations` table holds a row for it. That row is written for both
  sides when the conversation is created and is never removed while the
  account lives: deleting a chat only marks it hidden, so a user who deleted
  a chat is still a participant and keeps reaching it. Managed creators and
  their representatives are separate accounts with their own tokens; each
  one reaches exactly the conversations of the account it is signed in as
  (the app switches accounts, it never reads another account's chat).

  The check is the same read the chat already does to send a message or to
  join `chat:<id>`: one partition, the caller's own conversation list. The
  row it returns rides along (`conn.assigns.conversation`), so a caller that
  needs `cleared_at` or the other side's id does not read it again.

  The lookup is resolved through `Application.get_env/3` so tests can swap
  Cassandra for a stub.
  """

  alias ChatService.Conversations.Conversation

  @callback find_conversation(user_id :: String.t(), conversation_id :: String.t()) ::
              {:ok, Conversation.t()} | {:error, :not_found | :query_failed}

  @callback get_message(conversation_id :: String.t(), message_id :: String.t()) ::
              {:ok, term()} | {:error, term()}

  @uuid ~r/\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\z/

  @doc """
  The caller's row for this conversation, or `{:error, :not_found}` when they
  are not in it. A malformed id is not found too, without reaching Cassandra.
  """
  @spec fetch(String.t() | nil, String.t() | nil) ::
          {:ok, Conversation.t()} | {:error, :not_found | :query_failed}
  def fetch(user_id, conversation_id)
      when is_binary(user_id) and user_id != "" and is_binary(conversation_id) do
    if Regex.match?(@uuid, conversation_id) do
      impl().find_conversation(user_id, String.downcase(conversation_id))
    else
      {:error, :not_found}
    end
  end

  def fetch(_user_id, _conversation_id), do: {:error, :not_found}

  @doc """
  `:ok` when `message_id` is a message of `conversation_id`. Reactions are
  stored by message id alone, so without this a participant of one chat could
  read or add reactions on a message of another one by naming it.
  """
  @spec message_in_conversation(String.t(), String.t() | nil) ::
          :ok | {:error, :not_found | :query_failed}
  def message_in_conversation(conversation_id, message_id)
      when is_binary(conversation_id) and is_binary(message_id) do
    if Regex.match?(@uuid, message_id) do
      case impl().get_message(conversation_id, message_id) do
        {:ok, _message} -> :ok
        {:error, :not_found} -> {:error, :not_found}
        {:error, _reason} -> {:error, :query_failed}
      end
    else
      {:error, :not_found}
    end
  end

  def message_in_conversation(_conversation_id, _message_id), do: {:error, :not_found}

  defp impl do
    Application.get_env(:chat_service, :participation_lookup, __MODULE__.Cassandra)
  end
end

defmodule ChatService.Conversations.Participation.Cassandra do
  @moduledoc "Default lookup for `ChatService.Conversations.Participation`."

  @behaviour ChatService.Conversations.Participation

  @impl true
  def find_conversation(user_id, conversation_id),
    do: ChatService.Conversations.ConversationService.find_conversation(user_id, conversation_id)

  @impl true
  def get_message(conversation_id, message_id),
    do: ChatService.Messages.MessageService.get_message(conversation_id, message_id)
end
