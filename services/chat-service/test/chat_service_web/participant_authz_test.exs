defmodule ChatServiceWeb.ParticipantAuthzTest do
  @moduledoc """
  Dec 22 2026: account 334 read with 200 the private conversation between
  332 and 333 just by naming its id (GET /messages/:chat_id), and the mark
  read and reactions routes had the same hole. Every route that names a
  conversation now answers 404 to anyone who is not in it, and the chat
  channel refuses the join the same way.

  Cassandra is replaced by a stub lookup (`:participation_lookup`), so a
  refused request never reaches the controllers: if it did, with no Cassandra
  in the test run, it would crash instead of answering 404.
  """

  use ExUnit.Case, async: false
  @moduletag :capture_log
  import Plug.Test
  import Plug.Conn

  alias ChatService.Conversations.Conversation
  alias ChatService.Conversations.Participation
  alias ChatServiceWeb.Plugs.RequireParticipant

  @secret Application.compile_env!(:chat_service, ChatService.Auth.JWT)[:secret]
  @issuer "atto-sound-user-service"

  # 332 and 333 talk in @chat; 334 is the outsider.
  @chat "50f75489-f404-4e3a-b39c-60d723054f3b"
  @message "0c5a2e10-df4b-11f0-8000-000000000001"
  @other_message "0c5a2e10-df4b-11f0-8000-000000000002"

  defmodule StubLookup do
    @behaviour ChatService.Conversations.Participation

    @impl true
    def find_conversation(user_id, conversation_id) do
      send(self(), {:lookup, user_id, conversation_id})

      case Application.get_env(:chat_service, :participation_stub) do
        :query_failed ->
          {:error, :query_failed}

        %{} = rows ->
          case Map.fetch(rows, {user_id, conversation_id}) do
            {:ok, conversation} -> {:ok, conversation}
            :error -> {:error, :not_found}
          end
      end
    end

    @impl true
    def get_message(conversation_id, message_id) do
      messages = Application.get_env(:chat_service, :participation_stub_messages, [])

      if {conversation_id, message_id} in messages,
        do: {:ok, %{message_id: message_id}},
        else: {:error, :not_found}
    end
  end

  setup do
    previous = Application.get_env(:chat_service, :participation_lookup)
    Application.put_env(:chat_service, :participation_lookup, StubLookup)

    Application.put_env(:chat_service, :participation_stub, %{
      {"332", @chat} => conversation("332", "333"),
      {"333", @chat} => conversation("333", "332")
    })

    Application.put_env(:chat_service, :participation_stub_messages, [{@chat, @message}])

    on_exit(fn ->
      if previous,
        do: Application.put_env(:chat_service, :participation_lookup, previous),
        else: Application.delete_env(:chat_service, :participation_lookup)

      Application.delete_env(:chat_service, :participation_stub)
      Application.delete_env(:chat_service, :participation_stub_messages)
    end)

    :ok
  end

  defp conversation(user_id, participant_id) do
    %Conversation{
      user_id: user_id,
      conversation_id: @chat,
      participant_id: participant_id,
      participant_name: "",
      last_message: "",
      unread_count: 0
    }
  end

  defp token(sub) do
    signer = Joken.Signer.create("HS256", @secret)
    claims = %{"sub" => sub, "iss" => @issuer, "exp" => System.system_time(:second) + 3600}
    {:ok, jwt, _} = Joken.encode_and_sign(claims, signer)
    jwt
  end

  defp request(method, path, user_id, body \\ nil) do
    conn(method, path, body && Jason.encode!(body))
    |> put_req_header("content-type", "application/json")
    |> put_req_header("authorization", "Bearer " <> token(user_id))
    |> ChatServiceWeb.Endpoint.call([])
  end

  # Every route of the router that names a conversation, with sample ids.
  defp chat_routes do
    ChatServiceWeb.Router.__routes__()
    |> Enum.filter(&String.contains?(&1.path, ":chat_id"))
  end

  defp concrete(path) do
    path
    |> String.replace(":chat_id", @chat)
    |> String.replace(":message_id", @message)
    |> String.replace(":thread_id", @message)
    |> String.replace(":emoji", "%F0%9F%91%8D")
  end

  defp verb(route), do: route.verb |> Atom.to_string() |> String.upcase()

  describe "HTTP routes with a :chat_id" do
    test "the router has the routes the app uses" do
      paths = Enum.map(chat_routes(), &{&1.verb, &1.path})

      for expected <- [
            {:get, "/api/v1/messages/:chat_id"},
            {:post, "/api/v1/messages/:chat_id/read"},
            {:get, "/api/v1/messages/:chat_id/:message_id/reactions"},
            {:get, "/api/v1/messages/:chat_id/threads/:thread_id"},
            {:get, "/api/v1/messages/:chat_id/pinned"}
          ] do
        assert expected in paths
      end
    end

    test "an account outside the conversation gets 404 on every one of them" do
      for route <- chat_routes() do
        conn =
          request(verb(route), concrete(route.path), "334", %{"content" => "x", "emoji" => "x"})

        assert conn.status == 404,
               "#{verb(route)} #{route.path} answered #{conn.status} to a non participant"

        assert %{"success" => false, "error" => "Conversation not found"} =
                 Jason.decode!(conn.resp_body)
      end
    end

    test "the 404 for a real conversation is the same as for one that does not exist" do
      real = request("GET", "/api/v1/messages/#{@chat}", "334")
      missing = request("GET", "/api/v1/messages/00000000-0000-0000-0000-000000000000", "334")

      assert real.status == 404
      assert missing.status == 404
      assert real.resp_body == missing.resp_body
    end

    test "the conversation is checked for the caller, never for the other side" do
      request("GET", "/api/v1/messages/#{@chat}", "334")
      assert_received {:lookup, "334", @chat}
      refute_received {:lookup, "332", _}
    end

    test "a malformed id is a 404 without touching Cassandra" do
      conn = request("GET", "/api/v1/messages/not-a-uuid", "334")
      assert conn.status == 404
      refute_received {:lookup, _, _}
    end
  end

  describe "RequireParticipant" do
    defp plug_conn(user_id, chat_id) do
      conn(:get, "/api/v1/messages/#{chat_id}")
      |> Map.put(:path_params, %{"chat_id" => chat_id})
      |> assign(:user_id, user_id)
      |> RequireParticipant.call([])
    end

    test "a participant passes, with their own row assigned" do
      for user <- ["332", "333"] do
        conn = plug_conn(user, @chat)
        refute conn.halted
        assert conn.assigns.conversation.user_id == user
      end
    end

    test "a participant who deleted the chat still passes" do
      Application.put_env(:chat_service, :participation_stub, %{
        {"332", @chat} => %{
          conversation("332", "333")
          | hidden: true,
            cleared_at: DateTime.utc_now()
        }
      })

      refute plug_conn("332", @chat).halted
    end

    test "an uppercase id finds the same conversation" do
      refute plug_conn("332", String.upcase(@chat)).halted
    end

    test "an outsider is halted with 404" do
      conn = plug_conn("334", @chat)
      assert conn.halted
      assert conn.status == 404
    end

    test "no user or no chat id is a 404" do
      assert plug_conn(nil, @chat).status == 404
      assert plug_conn("332", nil).status == 404
    end

    test "a Cassandra failure is a 500, never a pass" do
      Application.put_env(:chat_service, :participation_stub, :query_failed)
      conn = plug_conn("332", @chat)
      assert conn.halted
      assert conn.status == 500
    end
  end

  describe "Participation.message_in_conversation/2" do
    test "a message of the conversation is ok, one of another conversation is not found" do
      assert :ok = Participation.message_in_conversation(@chat, @message)
      assert {:error, :not_found} = Participation.message_in_conversation(@chat, @other_message)
      assert {:error, :not_found} = Participation.message_in_conversation(@chat, "temp-123")
    end

    test "a participant asking for reactions of a message from another chat gets 404" do
      conn = request("GET", "/api/v1/messages/#{@chat}/#{@other_message}/reactions", "332")
      assert conn.status == 404
      assert %{"error" => "Message not found"} = Jason.decode!(conn.resp_body)
    end

    test "a participant cannot react to a message from another chat" do
      conn =
        request("POST", "/api/v1/messages/#{@chat}/#{@other_message}/reactions", "332", %{
          "emoji" => "x"
        })

      assert conn.status == 404
    end
  end

  describe "chat channel" do
    defp socket(user_id) do
      %Phoenix.Socket{
        assigns: %{user_id: user_id, token_exp: System.system_time(:second) + 3600},
        endpoint: ChatServiceWeb.Endpoint,
        handler: ChatServiceWeb.UserSocket,
        transport: :websocket
      }
    end

    test "an outsider cannot join, a participant can" do
      assert {:error, %{reason: "not_a_participant"}} =
               ChatServiceWeb.ChatChannel.join("chat:" <> @chat, %{}, socket("334"))

      assert {:ok, %{conversation_id: @chat}, _socket} =
               ChatServiceWeb.ChatChannel.join("chat:" <> @chat, %{}, socket("333"))
    end

    test "a reaction over the channel to a message of another chat is refused" do
      joined = %{socket("332") | assigns: Map.put(socket("332").assigns, :conversation_id, @chat)}

      assert {:reply, {:error, %{reason: "message_not_found"}}, _} =
               ChatServiceWeb.ChatChannel.handle_in(
                 "add_reaction",
                 %{"message_id" => @other_message, "emoji" => "x"},
                 joined
               )
    end
  end
end
