defmodule ChatServiceWeb.ReactionController do
  use Phoenix.Controller, formats: [:json]
  require Logger

  alias ChatService.Conversations.Participation
  alias ChatService.Reactions.ReactionService
  alias ChatService.Reactions.Reaction

  action_fallback ChatServiceWeb.FallbackController

  # RequireParticipant (router) already checked that the caller is in
  # :chat_id. Reactions are stored by message id alone, so reading or adding
  # one also checks that the message belongs to that conversation.

  @doc """
  GET /api/v1/messages/:chat_id/:message_id/reactions
  List all reactions for a message of this conversation.
  """
  def index(conn, %{"chat_id" => chat_id, "message_id" => message_id}) do
    with :ok <- Participation.message_in_conversation(chat_id, message_id),
         {:ok, reactions} <- ReactionService.get_reactions(message_id) do
      conn
      |> put_status(200)
      |> json(%{
        success: true,
        data: Enum.map(reactions, &Reaction.to_map/1)
      })
    else
      {:error, :not_found} ->
        message_not_found(conn)

      {:error, _reason} ->
        conn
        |> put_status(500)
        |> json(%{success: false, data: nil, error: "Failed to get reactions"})
    end
  end

  @doc """
  POST /api/v1/messages/:chat_id/:message_id/reactions
  Add a reaction. Body: %{"emoji" => string}
  """
  def create(conn, %{"chat_id" => chat_id, "message_id" => message_id} = params) do
    user_id = conn.assigns.user_id
    emoji = params["emoji"]

    if is_nil(emoji) || emoji == "" do
      conn
      |> put_status(400)
      |> json(%{success: false, data: nil, error: "emoji is required"})
    else
      with :ok <- Participation.message_in_conversation(chat_id, message_id),
           {:ok, reaction} <- ReactionService.add_reaction(message_id, chat_id, user_id, emoji) do
        conn
        |> put_status(201)
        |> json(%{success: true, data: Reaction.to_map(reaction)})
      else
        {:error, :not_found} ->
          message_not_found(conn)

        {:error, _reason} ->
          conn
          |> put_status(500)
          |> json(%{success: false, data: nil, error: "Failed to add reaction"})
      end
    end
  end

  @doc """
  DELETE /api/v1/messages/:chat_id/:message_id/reactions/:emoji
  Remove a reaction. Only the caller's own reaction is removed.
  """
  def delete(conn, %{"chat_id" => chat_id, "message_id" => message_id, "emoji" => emoji}) do
    user_id = conn.assigns.user_id

    case ReactionService.remove_reaction(message_id, chat_id, user_id, emoji) do
      :ok ->
        conn
        |> put_status(200)
        |> json(%{success: true, data: %{status: "removed"}})

      {:error, _reason} ->
        conn
        |> put_status(500)
        |> json(%{success: false, data: nil, error: "Failed to remove reaction"})
    end
  end

  defp message_not_found(conn) do
    conn
    |> put_status(404)
    |> json(%{success: false, data: nil, error: "Message not found"})
  end
end
