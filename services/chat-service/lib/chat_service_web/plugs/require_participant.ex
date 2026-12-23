defmodule ChatServiceWeb.Plugs.RequireParticipant do
  @moduledoc """
  Every HTTP route that names a conversation in its path (`:chat_id`) goes
  through here, mounted once in the router. A caller who is not a participant
  gets 404, the same answer as a conversation that does not exist, so the
  response never confirms that a conversation id is real.

  Until Dec 22 2026 the messages, mark read and reactions routes skipped the
  check: any signed in account that knew a conversation id read that private
  chat with 200.

  On success the caller's conversation row is left in
  `conn.assigns.conversation` so the action does not read it again. Routes
  that also name a message (reactions) check that the message belongs to the
  conversation in the controller, with
  `ChatService.Conversations.Participation.message_in_conversation/2`.
  """

  import Plug.Conn

  alias ChatService.Conversations.Participation

  require Logger

  def init(opts), do: opts

  def call(conn, _opts) do
    user_id = conn.assigns[:user_id]
    chat_id = conn.path_params["chat_id"]

    case Participation.fetch(user_id, chat_id) do
      {:ok, conversation} ->
        assign(conn, :conversation, conversation)

      {:error, :not_found} ->
        # One line per refusal so an attempt is countable in the logs (the
        # request log line carries the path, this one carries who asked).
        Logger.warning("[AUTHZ] not_a_participant user=#{user_id} chat=#{chat_id} #{conn.method}")

        reply(conn, 404, "Conversation not found")

      {:error, reason} ->
        Logger.error(
          "[AUTHZ] participation check failed user=#{user_id} chat=#{chat_id}: #{inspect(reason)}"
        )

        reply(conn, 500, "Failed to verify conversation")
    end
  end

  defp reply(conn, status, error) do
    conn
    |> put_resp_content_type("application/json")
    |> send_resp(status, Jason.encode!(%{success: false, data: nil, error: error}))
    |> halt()
  end
end
